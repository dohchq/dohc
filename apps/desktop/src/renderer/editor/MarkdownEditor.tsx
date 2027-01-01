import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { ShellErrorReporter } from "../shell/useShellError";
import { Extension, resolveFocusPosition, type Editor, type JSONContent } from "@tiptap/core";
import {
  parseRichdocMarkdown,
  readingLinkSpelling,
  serializeRichdocBody,
} from "@dohc/ydoc-projection";
import {
  DohcLink,
  DohcMarkdownTable,
  DohcTaskItem,
  escapeHighlightMarkdown,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions/placeholder";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  ArrowDown,
  ArrowUp,
  CheckCheck,
  Square,
  Bold,
  Code,
  Highlighter,
  Italic,
  Link as LinkIcon,
  MessageSquarePlus,
  MessagesSquare,
  RemoveFormatting,
  Strikethrough,
  Underline as UnderlineIcon,
} from "lucide-react";
import { matchesShortcut, shortcutText, type ShortcutId } from "../../shortcuts/shortcutRegistry";
import type * as Y from "yjs";
import { desktopMarkdownExtensions, type DohcImageStorage } from "./extensions";
import type { ImageSrcContext } from "./imageSrc";
import {
  documentReplacementMap,
  handleImageDrop,
  handleImagePaste,
  handlePaneImageDragOver,
  handlePaneImageDrop,
  pickAndInsertImages,
  type ImagePasteContext,
} from "./imagePaste";
import {
  chooseUrlForm,
  dismissUrlPasteOffer,
  makeUrlPasteOfferPlugin,
  urlPasteOfferKeyDown,
  type UrlForm,
  type UrlPasteOfferState,
} from "./urlPaste";
import { UrlPasteOffer } from "./UrlPasteOffer";
import { bridge } from "../bridge";
import { useSeenWidget } from "../canvas/seen";
import { FindReplaceBar } from "./FindReplaceBar";
import { RewritePreview } from "./RewritePreview";
import { ReportFirstLine } from "./FirstLine";
import { NoteSlips } from "./NoteSlips";
import type { OpenSlips } from "./useSlipHost";
import { findReplaceExtension, runFindCommand } from "./findReplace";
import { onEditorMenuCommand } from "./editorMenuCommands";
import { makeInlineAtomPlugin } from "./inlineAtomPlugin";
import { makeTableControlsPlugin } from "./tableControls";
import {
  CLOSED_LINK_MENU_STATE,
  computeLinkMenuState,
  LinkMenu,
  makeDocumentChangeAutolinkGuard,
  makeLinkMenuExtension,
  makeLinkMenuPlugin,
  type LinkMenuState,
} from "./linkMenu";
import type { WorkspaceLinkTarget } from "../linkActivation";
import {
  makeWikilinkPlugin,
  wikilinkLookup,
  wikilinkFile,
  wikilinkPluginKey,
  type AutocompleteState,
  type WikilinkFile,
} from "./wikilinkPlugin";
import { makeMentionPlugin } from "./mentionTrigger";
import { WikilinkPicker } from "./WikilinkPicker";
import { makeEmojiPlugin } from "./emojiTrigger";
import { EmojiPicker } from "./EmojiPicker";
import {
  CLOSED_SLASH_COMMAND_STATE,
  dismissSlashCommand,
  makeSlashCommandPlugin,
  runSlashCommand as runSlashCommandCore,
  slashCommandStatesEqual,
  SlashCommandMenu,
  type SlashCommandId,
  type SlashCommandState,
} from "./slashCommands";
import {
  BlockMenu,
  blockMenuCurrent,
  CLOSED_BLOCK_MENU_STATE,
  serializeBlockToMarkdown,
  deleteBlock,
  duplicateBlock,
  insertBlockAfter as insertBlockAfterCore,
  makeBlockControlsPlugin,
  resolveBlockMenuState,
  turnBlockInto,
  TurnIntoMenu,
  type BlockMenuEntry,
  type BlockMenuState,
} from "./blockControls";
import { TABLE_CELL_MIN_WIDTH } from "./tableSizing";
import {
  makeCodeBlockChromePlugin,
  makeCodeBlockContinuationPlugin,
  makeEmptyListItemFocusPlugin,
} from "./codeBlockChrome";
import { makeBlockExitPlugin } from "./blockExit";
import { makeOffscreenBlocksPlugin } from "./offscreenBlocks";
import { makeCalloutChromePlugin } from "./calloutChrome";
import { makeCodeHighlightPlugin } from "./codeHighlight";
import {
  collaborationLoadError,
  currentCollaborationExtensionsLoad,
  loadCollaborationExtensions,
  type BodySequenceModules,
} from "./collaborationExtensions";
import { makeMermaidPreviewPlugin } from "./mermaidRender";
import {
  createVisualBlockStore,
  focusVisualBlockSource,
  makeVisualBlockPlugin,
} from "./visualBlockRender";
import { VisualBlock } from "../markdown/VisualBlock";
import {
  FLASH_CLASS,
  OutlinePanel,
  makeHeadingFlashPlugin,
  revealDocPosition,
  type HeadingNavigationTarget,
} from "./OutlinePanel";
import { intraBlockRange, type IntraBlockMatch } from "./intraBlock";
import { RedoKeys } from "./redoKeys";
import { SafeTrailingNode } from "./safeTrailingNode";
import { hasFormattableSelection, selectionFormat } from "./selectionFormat";
import { documentChange } from "./pmHelpers";
import { AskInRoom } from "./askInRoom";
import { useCopyFor } from "./useCopyFor";
import { findQuote, quoteForSelection } from "./commentAnchors";
import { makeCommentHighlightPlugin, setCommentAnchors } from "./commentHighlights";
import { makeIncomingTextPlugin } from "./incomingText";
import { makeChangeMarksPlugin, setChangeMarks, type ChangeMarkOpenRequest } from "./changeMarks";
import type { BlockChangeMark } from "./changeMarksModel";
import { ChangeMarkPopover, type ChangeMarkPopoverState } from "./ChangeMarkPopover";
import {
  publishCommentPlaces,
  requestFileComment,
  useFileCommentReveal,
  useFileComments,
  type CommentAnchor,
} from "../workbench/fileComments";
import { sharedBodySequenceHistory } from "./sharedCollaborationHistory";
import { HistoryInput } from "./historyInput";
import { bodySequencePositions } from "./collabPositions";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  readsBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { caretBeforeRemoteChanges } from "@dohc/ydoc-projection/caret-before-remote-changes";
import {
  clearFormatting,
  literalPunctuationPlugin,
  markTypedPunctuation,
} from "@dohc/ydoc-projection/literal-punctuation";
import { ListConversions } from "./listEditing";
import {
  editOutline,
  type OutlineAction,
  parseMarkdownListClipboard,
} from "@dohc/ydoc-projection/outline-editing";
import { useCopy } from "../ui/CopyButton";
import { GhostButton } from "../ui/controls";
import { clipboardText, leafText } from "./clipboardText";
import { CanvasTopLayer } from "../ui/CanvasTopLayer";
import { PendingState } from "../ui/PendingState";
import { useAsyncResponseEffect } from "../useAsyncResponseEffect";
import "./editorControls.css";

export type MarkdownEditorHandle = {
  focus: (position?: "start" | "end" | number | { x: number; y: number }) => void;
  /** Where the caret is while this editor has focus. */
  caret: () => number | null;
  getMarkdown: () => string;
  replaceMarkdown: (markdown: string) => void;
  /** False when the editor refused the text, so the caller keeps it elsewhere. */
  insertTypedText: (text: string, caret: number, at?: "start" | "end") => boolean;
};

type MarkdownEditorCollab = {
  ydoc: Y.Doc;
  status: "disabled" | "connecting" | "connected" | "disconnected";
  peerCount: number;
  synced: boolean;
};

/** A one-shot request to reveal a top-level block, by its index in document
 * order. `nonce` lets a caller repeat the same block. This is the seam a
 * search line jump lands on: the caller maps its Markdown line to a block
 * (renderer/editor/lineBlocks.ts) and the editor reveals it.
 *
 * `match` carries the block's own source lines and which of them matched, so
 * a hundred-item list or a long fence reveals the matched line rather than
 * its top. The refinement is resolved against the live nodes at reveal
 * time and drops to the block start whenever it cannot be proven — the same
 * one-shot target either way. */
export type BlockNavigationTarget = {
  index: number;
  nonce: number;
  match?: IntraBlockMatch;
};

export type MarkdownEditorProps = {
  value: string;
  onDirty: (materialize: () => string) => void;
  onFocus?: () => void;
  workspaceId: string;
  path: string;
  comments?: boolean;
  knownFiles: ReadonlyArray<WikilinkFile>;
  onOpenWikilink?: (path: string) => void;
  onOpenWorkspaceLink?: (target: WorkspaceLinkTarget) => void;
  headingTarget?: HeadingNavigationTarget;
  blockTarget?: BlockNavigationTarget;
  onBlockTargetConsumed?: (nonce: number) => void;
  resolveWorkspaceAssetUrl?: (workspacePath: string) => string | null;
  readOnly?: boolean;
  pullApart?: OpenSlips;
  copySourceId?: string | null;
  collab?: MarkdownEditorCollab | null;
  changeMarks?: readonly BlockChangeMark[];
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  onDismissChangeMarks?: () => void;
};

type MarkdownEditorInnerProps = MarkdownEditorProps & {
  collaborationExtensions: BodySequenceModules | null;
};

const LARGE_DOCUMENT_PLACEHOLDER_LIMIT_CHARS = 64 * 1024;

// Link's default openOnClick calls window.open directly — a pure deny in
// this app's security model (see electronSecurity.ts) — and linkOnPaste
// would double up with linkMenu.tsx's own paste-over-selection handling.
// Both are owned by linkMenu.tsx's plugin instead.
const LINK_MARK_OPTIONS = { openOnClick: false, linkOnPaste: false };
// Dropcursor defaults to a thin `currentColor` line (width 1). Paint it in the
// brand accent at 2px so the "this is where the drop lands" indicator reads
// clearly against warm paper and charcoal alike — the inline style resolves the
// CSS variable against the editor's cascade.
const DROP_CURSOR_OPTIONS = { color: "var(--dohc-accent)", width: 2 };
// Inline code is a literal, such as a booking code or a command, so the
// spellchecker leaves it alone.
const CODE_MARK_OPTIONS = { HTMLAttributes: { spellcheck: "false" } };
// bulletList and orderedList: false on both starter kits hand the nodes to the
// projection's MarkdownBulletList and MarkdownOrderedList in
// STATIC_EDITOR_EXTENSIONS, as the projection's own
// schema does. The editor lists the projection's Markdown extensions before
// the starter kit, as the projection does, so the two schemas rank marks the
// same: highlight above bold, italic, strike, underline, and code.
// Both kits leave the link to the projection's DohcLink, which carries a
// file link's short spelling.
const STARTER_OPTIONS = {
  trailingNode: false,
  bulletList: false,
  orderedList: false,
  listItem: false,
  dropcursor: DROP_CURSOR_OPTIONS,
  link: false,
  code: CODE_MARK_OPTIONS,
} as const;
const LOCAL_STARTER_KIT = StarterKit.configure(STARTER_OPTIONS);
const COLLAB_STARTER_KIT = StarterKit.configure({ ...STARTER_OPTIONS, undoRedo: false });
const LINK_EXTENSION = DohcLink.configure(LINK_MARK_OPTIONS);
const PLACEHOLDER_EXTENSION = Placeholder.configure({
  includeChildren: true,
  // Only the block the cursor is in shows its hint — with `false`, every
  // empty paragraph in the document stamps "Type '/' for commands" at once.
  showOnlyCurrent: true,
  placeholder: ({ node }) => {
    if (
      node.type.name === "tableCell" ||
      node.type.name === "tableHeader" ||
      node.type.name === "codeBlock" ||
      node.type.spec.code === true
    ) {
      return "";
    }
    if (node.type.name === "heading") return "Heading";
    return "Type '/' for commands";
  },
});
const TABLE_EXTENSION = DohcMarkdownTable.configure({
  resizable: true,
  // A useful default column measure makes appended columns grow the table
  // past the reading column instead of compressing every cell indefinitely.
  // The tableWrapper owns horizontal scrolling in styles.css.
  cellMinWidth: TABLE_CELL_MIN_WIDTH,
  // The block gutter selects a whole table as a node, so Backspace and Delete
  // remove it. Tiptap otherwise turns that selection into a cell selection.
  allowTableNodeSelection: true,
});
const LandingTaskItem = DohcTaskItem.extend({
  addNodeView() {
    const render = this.parent?.();
    if (!render) return null;
    return (props) => ({
      ...render(props),
      ignoreMutation: (mutation) =>
        mutation.type === "attributes" && mutation.target instanceof HTMLInputElement,
    });
  },
});
const STATIC_EDITOR_EXTENSIONS = [
  RedoKeys,
  HistoryInput,
  ListConversions,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
  LandingTaskItem,
  TableKit.configure({ table: false }),
  TABLE_EXTENSION,
  Extension.create({
    name: "dohcLiteralPunctuationInput",
    addProseMirrorPlugins: () => [literalPunctuationPlugin()],
  }),
];

// The editor reads Markdown through the projection's parser, so it keeps
// exactly what every other surface keeps. An empty body is left to the
// editor's own empty document, which fills in a paragraph.
/** A file's body, keeping each short link and each punctuation character as the file spells it. */
const fileBody = (markdown: string) =>
  readingLinkSpelling(true, () => parseRichdocMarkdown(markdown, undefined, undefined, true, true));

function markdownContent(markdown: string): JSONContent | string {
  const json = fileBody(markdown);
  return json.content?.length ? json : "";
}

function BubbleButton(props: {
  label: string;
  shortcut?: ShortcutId;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const title = props.shortcut
    ? `${props.label} (${shortcutText(props.shortcut, window.dohcDesktop?.platform)})`
    : props.label;
  return (
    <button
      type="button"
      aria-label={props.label}
      aria-pressed={props.active}
      disabled={props.disabled}
      title={title}
      className={`dohc-bubble-menu__button${props.active ? " is-active" : ""}`}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

function applyOutline(view: EditorView, action: OutlineAction, history: Y.UndoManager | null) {
  if (!view.editable || view.composing) return false;
  const handled = editOutline(action)(view.state, (tr) => {
    history?.stopCapturing();
    view.dispatch(history ? tr : closeHistory(tr));
    if (history) history.stopCapturing();
    else view.dispatch(closeHistory(view.state.tr));
  });
  if (handled) view.focus();
  return handled;
}

function outlineShortcut(event: KeyboardEvent): OutlineAction | null {
  if (event.isComposing || event.keyCode === 229) return null;
  const platform = window.dohcDesktop?.platform;
  if (event.key === "ArrowUp" && matchesShortcut(event, "editor-move-up", platform))
    return "moveUp";
  if (event.key === "ArrowDown" && matchesShortcut(event, "editor-move-down", platform))
    return "moveDown";
  if (event.key === "Enter" && matchesShortcut(event, "editor-toggle-done", platform))
    return "toggleDone";
  return null;
}

// The bubble menu's contents. The editor does not re-render React on each
// transaction, so the toolbar reads the block and marks under the selection
// from the editor's state; a render-time read showed the previous
// selection's. selectionFormat keeps that read cheap on every keystroke.
function SelectionToolbar(props: {
  editor: Editor;
  history: Y.UndoManager | null;
  onOpenLink: () => void;
  onRewrite?: () => void;
  onCopyFor?: () => void;
  onComment?: () => void;
}) {
  const { editor } = props;
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => selectionFormat(current.state),
  });
  const outline = active.outline;
  const ask = useContext(AskInRoom);
  const run = (action: OutlineAction) => applyOutline(editor.view, action, props.history);
  return (
    <>
      <TurnIntoMenu editor={editor} activeId={active.block} />
      {props.onCopyFor && <GhostButton onClick={props.onCopyFor}>Copy for…</GhostButton>}
      {props.onRewrite && active.canRewrite ? (
        <GhostButton
          title={`Try rewrite (${shortcutText("editor-rewrite", window.dohcDesktop?.platform)})`}
          onClick={props.onRewrite}
        >
          Try rewrite
        </GhostButton>
      ) : null}
      {outline && (outline.moveUp || outline.moveDown || outline.checked !== null) ? (
        <>
          <span className="dohc-bubble-menu__divider" aria-hidden="true" />
          {outline.checked !== null ? (
            <BubbleButton
              label={outline.checked ? "Reopen to-dos" : "Complete to-dos"}
              shortcut="editor-toggle-done"
              onClick={() => run("toggleDone")}
            >
              {outline.checked ? (
                <Square size={14} aria-hidden />
              ) : (
                <CheckCheck size={15} aria-hidden />
              )}
            </BubbleButton>
          ) : null}
          {outline.moveUp || outline.moveDown ? (
            <>
              <BubbleButton
                label="Move up"
                shortcut="editor-move-up"
                disabled={!outline.moveUp}
                onClick={() => run("moveUp")}
              >
                <ArrowUp size={15} aria-hidden />
              </BubbleButton>
              <BubbleButton
                label="Move down"
                shortcut="editor-move-down"
                disabled={!outline.moveDown}
                onClick={() => run("moveDown")}
              >
                <ArrowDown size={15} aria-hidden />
              </BubbleButton>
            </>
          ) : null}
        </>
      ) : null}
      <span className="dohc-bubble-menu__divider" aria-hidden="true" />
      <BubbleButton
        label="Bold"
        shortcut="editor-bold"
        active={active.bold}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <Bold size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Italic"
        shortcut="editor-italic"
        active={active.italic}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <Italic size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Underline"
        shortcut="editor-underline"
        active={active.underline}
        onClick={() => editor.chain().focus().toggleUnderline().run()}
      >
        <UnderlineIcon size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Strikethrough"
        shortcut="editor-strike"
        active={active.strike}
        onClick={() => editor.chain().focus().toggleStrike().run()}
      >
        <Strikethrough size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Code"
        shortcut="editor-code"
        active={active.code}
        onClick={() => editor.chain().focus().toggleCode().run()}
      >
        <Code size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Highlight"
        shortcut="editor-highlight"
        active={active.highlight}
        onClick={() => editor.chain().focus().toggleMark("highlight").run()}
      >
        <Highlighter size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Link"
        shortcut="editor-link"
        active={active.link}
        onClick={props.onOpenLink}
      >
        <LinkIcon size={14} aria-hidden />
      </BubbleButton>
      <BubbleButton
        label="Clear formatting"
        onClick={() =>
          editor
            .chain()
            .focus()
            .command(({ tr }) => clearFormatting(tr))
            .run()
        }
      >
        <RemoveFormatting size={14} aria-hidden />
      </BubbleButton>
      {ask && (
        <BubbleButton
          label="Ask in Room"
          onClick={() => {
            const { from, to } = editor.state.selection;
            const text = editor.state.doc.textBetween(from, to, "\n", leafText);
            if (text.trim()) ask(text);
          }}
        >
          <MessagesSquare size={15} aria-hidden />
        </BubbleButton>
      )}
      {props.onComment ? (
        <>
          <span className="dohc-bubble-menu__divider" aria-hidden="true" />
          <BubbleButton label="Comment" onClick={props.onComment}>
            <MessageSquarePlus size={14} aria-hidden />
          </BubbleButton>
        </>
      ) : null}
    </>
  );
}

const NO_ANCHORS: readonly CommentAnchor[] = [];
const NO_CHANGE_MARKS: readonly BlockChangeMark[] = [];

/** Reveal the block `target` names, clamped to the last block — the caller's
 *  index comes from Markdown that can have drifted from the live document,
 *  and the nearest block is the honest answer. No cursor move: an external
 *  jump reveals the passage, it does not take over the caret (the heading
 *  seam navigates the same way).
 *
 *  A matched line inside the block is revealed instead when intraBlock.ts can
 *  prove where it sits. Two ways that refinement is dropped: it says
 *  so, or it resolved to a range that rendered nothing to scroll. Both leave
 *  the block start, which is what this did before it could refine anything. */
function scrollToBlock(editor: Editor, target: BlockNavigationTarget): (() => void) | undefined {
  const doc = editor.state.doc;
  if (doc.childCount === 0) return;
  const child = Math.min(Math.max(target.index, 0), doc.childCount - 1);
  let pos = 0;
  for (let before = 0; before < child; before += 1) pos += doc.child(before).nodeSize;
  // A clamped index is a different block from the one the lines were sliced
  // from, so the refinement no longer speaks for it.
  const range =
    target.match && child === target.index
      ? intraBlockRange(doc.child(child), pos, target.match, (source) =>
          renderInlineText(editor, source),
        )
      : null;
  if (range) {
    const revealed = revealDocPosition(editor, range, () =>
      editor.view.dom.querySelector<HTMLElement>(`.${FLASH_CLASS}`),
    );
    if (revealed) return revealed;
  }
  return revealDocPosition(editor, pos, () => {
    const dom = editor.view.nodeDOM(pos);
    return dom instanceof HTMLElement ? dom : null;
  });
}

function renderInlineText(editor: Editor, source: string): string {
  try {
    return editor.schema.nodeFromJSON(parseRichdocMarkdown(source)).textContent;
  } catch {
    return source;
  }
}

/** Tab focus leaves Chromium's caret at the editor root, (view.dom, 0), and
 *  here the Selection API usually reports no range at all. ProseMirror's
 *  focus handler finds that equal to its last, empty, selection and writes
 *  nothing, so typed text has no caret. Write the state selection unless the
 *  DOM caret is already inside the content. A click places its caret later. */
function placeCaretOnFocus(view: EditorView): void {
  const anchor = view.dom.ownerDocument.getSelection()?.anchorNode;
  if (anchor && anchor !== view.dom && view.dom.contains(anchor)) return;
  view.focus();
}

/** ProseMirror reads a caret the browser moved when selectionchange arrives,
 *  and Chromium can deliver that event after the next key. Enter right after
 *  a click then split the block at the old selection. Read the DOM selection
 *  first. ProseMirror's own keydown flushes only pending DOM mutations. */
function readCaretBeforeKey(view: EditorView, event: KeyboardEvent): false {
  if (event.keyCode !== 229) {
    (view as EditorView & { domObserver: { flush(): void } }).domObserver.flush();
  }
  return false;
}

const MarkdownEditorInner = forwardRef<MarkdownEditorHandle, MarkdownEditorInnerProps>(
  function MarkdownEditorInner(
    {
      value,
      onDirty,
      onFocus,
      knownFiles,
      onOpenWikilink,
      onOpenWorkspaceLink,
      headingTarget,
      blockTarget,
      onBlockTargetConsumed,
      resolveWorkspaceAssetUrl,
      readOnly,
      pullApart,
      copySourceId,
      collab,
      collaborationExtensions,
      workspaceId,
      path,
      comments,
      changeMarks,
      onOpenMomentDiff,
      onDismissChangeMarks,
    },
    ref,
  ) {
    const fileComments = useFileComments(workspaceId, comments ? path : null);
    const anchors = fileComments?.anchors ?? NO_ANCHORS;
    const anchorsRef = useRef(anchors);
    anchorsRef.current = anchors;
    const resolvedChangeMarks = changeMarks ?? NO_CHANGE_MARKS;
    const changeMarksRef = useRef<readonly BlockChangeMark[]>(resolvedChangeMarks);
    changeMarksRef.current = resolvedChangeMarks;
    const [changePopover, setChangePopover] = useState<ChangeMarkPopoverState | null>(null);
    const changePopoverRef = useRef<ChangeMarkPopoverState | null>(changePopover);
    changePopoverRef.current = changePopover;
    const changeHoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const clearChangeHoverClose = useCallback(() => {
      if (changeHoverCloseTimer.current !== null) {
        clearTimeout(changeHoverCloseTimer.current);
        changeHoverCloseTimer.current = null;
      }
    }, []);
    const closeChangePopover = useCallback(() => {
      clearChangeHoverClose();
      setChangePopover(null);
    }, [clearChangeHoverClose]);
    const scheduleChangeHoverClose = useCallback(() => {
      clearChangeHoverClose();
      changeHoverCloseTimer.current = setTimeout(() => {
        changeHoverCloseTimer.current = null;
        setChangePopover((current) => (current?.mode === "hover" ? null : current));
      }, 150);
    }, [clearChangeHoverClose]);
    const onOpenChangeMarkRef = useRef<(request: ChangeMarkOpenRequest) => void>(() => {});
    onOpenChangeMarkRef.current = (request) => {
      clearChangeHoverClose();
      const current = changePopoverRef.current;
      if (request.mode === "click") {
        if (current && current.mode === "click" && current.mark.id === request.mark.id) {
          setChangePopover(null);
          return;
        }
        setChangePopover(request);
        return;
      }
      // Hover never replaces an explicitly clicked popover.
      if (current?.mode === "click") return;
      setChangePopover(request);
    };
    const onChangeMarkHoverLeaveRef = useRef<() => void>(() => {});
    onChangeMarkHoverLeaveRef.current = scheduleChangeHoverClose;
    useEffect(() => clearChangeHoverClose, [clearChangeHoverClose]);
    const commentFileRef = useRef({ workspaceId, path });
    commentFileRef.current = { workspaceId, path };
    const [acState, setAcState] = useState<AutocompleteState>({ active: false });
    const [mentionState, setMentionState] = useState<AutocompleteState>({
      active: false,
    });
    const [emojiState, setEmojiState] = useState<AutocompleteState>({
      active: false,
    });
    const [slashState, setSlashState] = useState<SlashCommandState>(CLOSED_SLASH_COMMAND_STATE);
    const [blockMenuState, setBlockMenuState] = useState<BlockMenuState>(CLOSED_BLOCK_MENU_STATE);
    const [chromeReady, setChromeReady] = useState(false);
    const [rewrite, setRewrite] = useState<TextSelection | null>(null);
    const [linkMenuState, setLinkMenuState] = useState<LinkMenuState>(CLOSED_LINK_MENU_STATE);
    const linkMenuStateRef = useRef<LinkMenuState>(linkMenuState);
    linkMenuStateRef.current = linkMenuState;
    const containerRef = useRef<HTMLDivElement>(null);
    const slashStateRef = useRef<SlashCommandState>(slashState);
    const blockMenuStateRef = useRef<BlockMenuState>(blockMenuState);
    const pickerOpen = useRef(false);
    pickerOpen.current = acState.active || mentionState.active || emojiState.active;
    const slashCommandRunnerRef = useRef<(id: SlashCommandId) => void>(() => {});
    const blockInsertRef = useRef<(pos: number) => void>(() => {});
    const blockMenuOpenRef = useRef<(pos: number, handle: HTMLElement) => void>(() => {});
    const knownFilesMap = wikilinkLookup(knownFiles);
    const knownFilesRef = useRef<ReadonlyMap<string, WikilinkFile>>(knownFilesMap);
    knownFilesRef.current = knownFilesMap;
    const includePlaceholdersRef = useRef(value.length <= LARGE_DOCUMENT_PLACEHOLDER_LIMIT_CHARS);
    const onOpenWikilinkRef = useRef<((target: string) => void) | null>(onOpenWikilink ?? null);
    const onOpenWorkspaceLinkRef = useRef<((target: WorkspaceLinkTarget) => void) | null>(
      onOpenWorkspaceLink ?? null,
    );
    // The offer a URL pasted on its own line raises, and its row. Mod+K in
    // the editor moves focus to the row.
    const [urlOffer, setUrlOffer] = useState<UrlPasteOfferState | null>(null);
    const urlOfferRowRef = useRef<HTMLDivElement>(null);
    const onFocusRef = useRef(onFocus);
    onFocusRef.current = onFocus;
    // The shell's error hook, for a code block's copy the clipboard refused.
    const reportError = useContext(ShellErrorReporter);
    const reportErrorRef = useRef(reportError);
    reportErrorRef.current = reportError;
    const positions = useMemo(
      () =>
        collab?.ydoc && collaborationExtensions
          ? bodySequencePositions(collab.ydoc, collaborationExtensions)
          : null,
      [collab?.ydoc, collaborationExtensions],
    );

    // ProseMirror invokes menu handlers outside React's render cycle. Keep the
    // imperative ref current in the same tick as the visual state so rapid
    // typing/arrow keys never read the previous menu query or selection.
    const publishSlashState = useCallback<Dispatch<SetStateAction<SlashCommandState>>>((update) => {
      const current = slashStateRef.current;
      const next = typeof update === "function" ? update(current) : update;
      slashStateRef.current = next;
      setSlashState((rendered) => (slashCommandStatesEqual(rendered, next) ? rendered : next));
    }, []);

    // Refs (not props) so the editorProps closures below — created once with
    // the editor — always resolve/write against the current document, even if
    // the same editor instance is reused across a path change.
    const imageContextRef = useRef<ImageSrcContext>({
      workspaceId,
      docPath: path,
      resolveWorkspaceAssetUrl,
    });
    const pasteContextRef = useRef<ImagePasteContext>({
      docPath: path,
      reportFailure: (failure) => reportErrorRef.current?.({ ...failure, retry: null }),
      writeAsset: (relativePath, bytes) =>
        bridge().writeWorkspaceAsset({
          workspaceId: imageContextRef.current.workspaceId,
          relativePath,
          bytes,
        }),
      // `/image` opens a MAIN-process dialog at the workspace root and comes
      // back with the chosen files' bytes — one round trip into the same
      // write+insert path paste and drop use.
      pickImages: async () => {
        const context = imageContextRef.current;
        const { isCurrent } = pasteContextRef.current;
        const { files, warning } = await bridge().pickImageFiles({
          workspaceId: context.workspaceId,
        });
        if (imageContextRef.current !== context || isCurrent?.() === false) return [];
        if (warning) reportErrorRef.current?.({ message: warning, retry: null });
        return files;
      },
      readAttachments: async () => {
        const result = await bridge().getWorkspaceSettings({
          workspaceId: imageContextRef.current.workspaceId,
        });
        return {
          location: result.settings.files.attachmentLocation,
          folderName: result.settings.files.attachmentFolderName,
        };
      },
      onBeforeInsert: () => onFocusRef.current?.(),
    });

    useLayoutEffect(() => {
      imageContextRef.current = {
        workspaceId,
        docPath: path,
        resolveWorkspaceAssetUrl,
      };
    }, [workspaceId, path, resolveWorkspaceAssetUrl]);

    useEffect(() => {
      blockMenuStateRef.current = blockMenuState;
    }, [blockMenuState]);

    useEffect(() => {
      onOpenWikilinkRef.current = onOpenWikilink ?? null;
    }, [onOpenWikilink]);

    useEffect(() => {
      onOpenWorkspaceLinkRef.current = onOpenWorkspaceLink ?? null;
    }, [onOpenWorkspaceLink]);

    const visualBlocksStore = useMemo(
      () => createVisualBlockStore(),
      [collab?.ydoc, positions, publishSlashState],
    );

    const dohcPlugins = useMemo(
      () =>
        Extension.create({
          name: "dohcDecorations",
          addProseMirrorPlugins() {
            const wikilinkClickPlugin = new Plugin({
              key: new PluginKey("dohc-wikilink-click"),
              props: {
                handleClick(_view, _pos, event) {
                  const target = event.target as HTMLElement | null;
                  const el = target?.closest(
                    "[data-wikilink-target], [data-dohc-wikilink]",
                  ) as HTMLElement | null;
                  if (!el) return false;
                  const path =
                    el.getAttribute("data-wikilink-target") ??
                    el.getAttribute("data-dohc-wikilink");
                  if (!path) return false;
                  event.preventDefault();
                  onOpenWikilinkRef.current?.(path);
                  return true;
                },
              },
            });

            return [
              makeSlashCommandPlugin({
                stateRef: slashStateRef,
                setState: publishSlashState,
                runCommandRef: slashCommandRunnerRef,
                positions,
              }),
              makeBlockControlsPlugin({
                onInsertRef: blockInsertRef,
                onOpenMenuRef: blockMenuOpenRef,
              }),
              makeOffscreenBlocksPlugin(),
              makeWikilinkPlugin(() => knownFilesRef.current, setAcState),
              makeMentionPlugin(setMentionState),
              makeEmojiPlugin(setEmojiState),
              wikilinkClickPlugin,
              makeHeadingFlashPlugin(),
              ...(positions ? [makeIncomingTextPlugin(positions)] : []),
              makeCommentHighlightPlugin({
                anchors: () => anchorsRef.current,
                onOpen: (threadIds) => {
                  const file = commentFileRef.current;
                  requestFileComment(file.workspaceId, file.path, { kind: "open", threadIds });
                },
                onPlaced: (places) => {
                  const file = commentFileRef.current;
                  publishCommentPlaces(file.workspaceId, file.path, places);
                },
              }),
              makeChangeMarksPlugin({
                marks: () => changeMarksRef.current,
                onOpenRef: onOpenChangeMarkRef,
                onHoverLeaveRef: onChangeMarkHoverLeaveRef,
              }),
              makeLinkMenuPlugin({
                positions,
                stateRef: linkMenuStateRef,
                setState: setLinkMenuState,
                openWorkspaceLink: (target) => onOpenWorkspaceLinkRef.current?.(target),
              }),
              makeCodeBlockChromePlugin(() => reportErrorRef.current),
              // After the slash-command plugin (menu keeps ArrowDown while
              // open), before code-block continuation (nested code escapes
              // past its callout) and StarterKit keymaps (Mod-Enter beats
              // HardBreak). Top-level code falls through on Mod-Enter.
              makeBlockExitPlugin(),
              makeCodeBlockContinuationPlugin(),
              makeCalloutChromePlugin(),
              makeCodeHighlightPlugin(),
              makeMermaidPreviewPlugin(),
              makeVisualBlockPlugin(visualBlocksStore),
              makeEmptyListItemFocusPlugin(),
              makeInlineAtomPlugin(),
              makeTableControlsPlugin({
                rowResizeEnabled: Boolean(collab?.ydoc),
              }),
              makeUrlPasteOfferPlugin(setUrlOffer, positions),
              ...(positions ? [makeDocumentChangeAutolinkGuard(positions)] : []),
            ];
          },
        }),
      [collab?.ydoc, positions, publishSlashState, visualBlocksStore],
    );

    // Cmd/Ctrl+K registered via addKeyboardShortcuts on its own extension —
    // linkMenu.tsx owns the shortcut logic; this is the one-line hookup.
    const linkMenuExtension = useMemo(
      () => makeLinkMenuExtension({ positions, setState: setLinkMenuState }),
      [positions],
    );

    const collaborationHistory = useMemo(
      () =>
        collab?.ydoc && collaborationExtensions
          ? sharedBodySequenceHistory(
              collab.ydoc,
              collaborationExtensions.editor.createBodySequenceHistory,
            )
          : null,
      [collab?.ydoc, collaborationExtensions],
    );

    const extensions = useMemo(() => {
      const collabYDoc = collab?.ydoc ?? null;
      const isCollab = Boolean(collabYDoc && collaborationExtensions);
      return [
        ...desktopMarkdownExtensions,
        isCollab ? COLLAB_STARTER_KIT : LOCAL_STARTER_KIT,
        LINK_EXTENSION,
        ...STATIC_EDITOR_EXTENSIONS,
        findReplaceExtension,
        ...(includePlaceholdersRef.current ? [PLACEHOLDER_EXTENSION] : []),
        ...(isCollab
          ? [
              collaborationExtensions!.BodySequence.configure({
                sequence: collabYDoc!.getText(BODY_SEQUENCE_FIELD),
                containers: collabYDoc!.getMap(BODY_CONTAINERS_FIELD),
                history: collaborationHistory!,
                unwritten: (why) =>
                  reportErrorRef.current?.({
                    message:
                      why === "overtaken"
                        ? "Someone else's change reached the note first, so dohc put it back as it was. Make your change again."
                        : "dohc can't save this change in a live note yet, so it put the note back as it was.",
                    retry: null,
                    identity: `unwritten-note-change:${commentFileRef.current.path}`,
                  }),
              }),
              Extension.create({
                name: "dohcCaretBeforeRemoteChanges",
                addProseMirrorPlugins: () => [caretBeforeRemoteChanges(collabYDoc!)],
              }),
            ]
          : [SafeTrailingNode]),
        dohcPlugins,
        linkMenuExtension,
      ];
    }, [
      collab?.ydoc,
      collaborationExtensions,
      collaborationHistory,
      dohcPlugins,
      linkMenuExtension,
    ]);

    const collabActive = Boolean(collab?.ydoc && collaborationExtensions);
    const startRewrite = (view: EditorView) => {
      const { selection } = view.state;
      if (
        !collaborationHistory ||
        !view.editable ||
        view.composing ||
        !(selection instanceof TextSelection) ||
        !selectionFormat(view.state).canRewrite
      )
        return false;
      setRewrite((open) => open ?? selection);
      return true;
    };
    const editor = useEditor(
      {
        extensions,
        content: collabActive ? undefined : value,
        editable: !readOnly,
        // Pasted plain text stays as written, as typed text does: the bold,
        // italic, strike and code paste rules would read `*` and backticks as
        // formatting. Only the link's rule runs, to link a pasted URL.
        enablePasteRules: [LINK_EXTENSION],
        // Register the image node view's per-editor context before the
        // ProseMirror view is built (createView reads the extension's storage),
        // so workspace-relative image srcs resolve on the very first paint.
        // Node views themselves are registered through their extensions'
        // addNodeView (TipTap 3.x ignores editorProps.nodeViews).
        onBeforeCreate({ editor }) {
          const imageStorage = editor.storage.image as DohcImageStorage | undefined;
          if (imageStorage) {
            imageStorage.resolveContext = () => imageContextRef.current;
          }
          // Markdown is parsed once, as the editor is built, not on every
          // render that passes the current value.
          if (!collabActive && typeof editor.options.content === "string") {
            editor.options.content = markdownContent(editor.options.content);
          }
        },
        editorProps: {
          clipboardTextParser: parseMarkdownListClipboard,
          clipboardTextSerializer: clipboardText,
          attributes: {
            class: "dohc-notion-editor",
            "data-testid": "markdown-editor",
            ...(collab?.ydoc ? { "data-note-format": "2" } : {}),
          },
          handlePaste: (view, event) => handleImagePaste(view, event, pasteContextRef.current),
          handleDrop: (view, event) =>
            handleImageDrop(view, event as DragEvent, pasteContextRef.current),
          handleKeyDown: (view, event) => {
            readCaretBeforeKey(view, event);
            if (
              !pickerOpen.current &&
              !slashStateRef.current.open &&
              !blockMenuStateRef.current.open &&
              !linkMenuStateRef.current.open
            ) {
              const action = outlineShortcut(event);
              if (action && applyOutline(view, action, collaborationHistory)) return true;
              if (
                event.altKey &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                matchesShortcut(event, "editor-rewrite", window.dohcDesktop?.platform)
              ) {
                return startRewrite(view);
              }
            }
            return urlPasteOfferKeyDown(view, event, () =>
              urlOfferRowRef.current?.querySelector("button")?.focus(),
            );
          },
          handleDOMEvents: {
            focus: (view) => {
              collaborationHistory?.stopCapturing();
              onFocusRef.current?.();
              placeCaretOnFocus(view);
              return false;
            },
            change: (view, { target: box }) => {
              if (!view.editable || !(box instanceof HTMLInputElement) || !box.checked)
                return false;
              if (box.closest("li")?.dataset.checked !== "true") return false;
              box.classList.remove("dohc-landed");
              void box.offsetWidth;
              box.classList.add("dohc-landed");
              box.onanimationend = () => box.classList.remove("dohc-landed");
              return false;
            },
          },
        },
        immediatelyRender: true,
        // Every programmatic change this component makes says so at the point
        // it makes it: `setContent` passes `emitUpdate: false`, `setEditable`
        // passes its own false. What reaches here after those is the user's
        // own edit, so it is reported. There is deliberately no window in which
        // updates are ignored. A window keyed on an animation frame would drop
        // keystrokes that arrive first.
        onUpdate({ editor, transaction }) {
          if (collabActive) return;
          if (!transaction.docChanged) return;
          const document = editor.state.doc;
          onDirty(() => serializeRichdocBody(escapeHighlightMarkdown(document.toJSON())));
        },
      },
      [extensions, collabActive],
    );

    useLayoutEffect(() => {
      setRewrite(null);
    }, [editor, workspaceId, path, readOnly]);

    // Picking or writing an image can outlast this editor, even when the
    // next note opens in the same pane and reuses the same path.
    useLayoutEffect(() => {
      let active = true;
      pasteContextRef.current = {
        ...pasteContextRef.current,
        docPath: path,
        isCurrent: () => active && !readOnly,
      };
      return () => {
        active = false;
      };
    }, [editor, workspaceId, path, readOnly]);

    useEffect(() => {
      // Tiptap 3's setEditable defaults emitUpdate to true — an editability
      // flip alone must not run the update pipeline (dirty tracking, save
      // scheduling) in non-collab mode; nothing about the document changed.
      editor?.setEditable(!readOnly, false);
    }, [editor, readOnly]);

    useEffect(() => {
      if (!editor || editor.isDestroyed) return;
      editor.view.dispatch(editor.state.tr.setMeta(wikilinkPluginKey, true));
    }, [editor, knownFilesMap]);

    // The links this note shows, for the mark its widget gets when one of them changes.
    const seen = useSeenWidget();
    useEffect(() => {
      if (!seen || !editor || editor.isDestroyed || knownFilesMap.size === 0) return;
      let last: string | undefined;
      const report = () => {
        const previews = wikilinkPluginKey.getState(editor.state)?.previews ?? [];
        const now = previews.map((link) => [link.target, link.display, link.resolved].join("\n"));
        // A document that is still loading is empty, so it says nothing of its links yet.
        if ((last === undefined && editor.isEmpty) || now.join("\n\n") === last) return;
        last = now.join("\n\n");
        const links = previews.map(({ target, display, resolved }) => {
          const file = wikilinkFile(target, knownFilesMap);
          const own = file !== undefined && file.path === path;
          const looks = JSON.stringify([display, resolved]);
          return [target, { looks, file: file?.path, own }] as const;
        });
        seen.links(new Map(links));
      };
      report();
      editor.on("transaction", report);
      return () => void editor.off("transaction", report);
    }, [seen, editor, knownFilesMap, path]);

    useEffect(() => {
      setChromeReady(false);
      if (!editor) return;
      const frame = requestAnimationFrame(() => setChromeReady(true));
      return () => cancelAnimationFrame(frame);
    }, [editor]);

    // The whole document pane is the image drop zone, not just the ProseMirror
    // element inside it. ProseMirror's handleDrop only fires for drops that land
    // on view.dom (it is also the only thing that preventDefaults `dragover`),
    // which left the page top-matter — icon, title, properties — dead to file
    // drops: dropping an image there did nothing at all. The pane listeners fill
    // that gap and route into the same placeImageFiles path; they ignore drags
    // without files, so in-editor block/image reordering stays ProseMirror's.
    useEffect(() => {
      const container = containerRef.current;
      const view = editor?.view;
      if (!container || !view) return;
      const pane = container.closest<HTMLElement>("[data-dohc-doc-pane]") ?? container;
      const onDrop = (event: DragEvent) => {
        handlePaneImageDrop(view, event, pasteContextRef.current);
      };
      pane.addEventListener("dragenter", handlePaneImageDragOver);
      pane.addEventListener("dragover", handlePaneImageDragOver);
      pane.addEventListener("drop", onDrop);
      return () => {
        pane.removeEventListener("dragenter", handlePaneImageDragOver);
        pane.removeEventListener("dragover", handlePaneImageDragOver);
        pane.removeEventListener("drop", onDrop);
      };
    }, [editor]);

    // Edit > Find on macOS, while focus is in this editor or its find bar.
    useEffect(() => {
      const container = containerRef.current;
      if (!container || !editor) return;
      return onEditorMenuCommand(container, (command) => runFindCommand(editor, command));
    }, [editor]);

    // A choice is its own undo step in either history, so Undo, like Ctrl+Z,
    // takes back the choice and keeps the paste.
    const chooseUrlOffer = useCallback(
      (form: UrlForm) => {
        if (!editor || editor.isDestroyed) return;
        collaborationHistory?.stopCapturing();
        chooseUrlForm(editor.view, form);
        collaborationHistory?.stopCapturing();
      },
      [editor, collaborationHistory],
    );
    const undoUrlOffer = useCallback(() => {
      if (!editor || editor.isDestroyed) return;
      editor.chain().focus().undo().run();
      dismissUrlPasteOffer(editor.view);
    }, [editor]);
    const dismissUrlOffer = useCallback(() => {
      if (editor && !editor.isDestroyed) dismissUrlPasteOffer(editor.view);
    }, [editor]);

    // The handle of the block whose menu is open closes it, like any trigger.
    const openBlockMenu = useCallback(
      (pos: number, handle: HTMLElement) => {
        const current = blockMenuStateRef.current;
        setBlockMenuState(
          current.open && current.pos === pos
            ? CLOSED_BLOCK_MENU_STATE
            : resolveBlockMenuState(pos, handle, editor?.state.doc),
        );
      },
      [editor],
    );

    const closeBlockMenu = useCallback(() => {
      setBlockMenuState(CLOSED_BLOCK_MENU_STATE);
    }, []);

    useEffect(() => {
      if (!editor || !blockMenuState.open) return;
      const closeOnChange = ({ transaction }: { transaction: Transaction }) => {
        if (documentChange(transaction.before, editor.state.doc).range) closeBlockMenu();
      };
      editor.on("transaction", closeOnChange);
      return () => {
        editor.off("transaction", closeOnChange);
      };
    }, [editor, blockMenuState.open, closeBlockMenu]);

    const { copy: copyMarkdown } = useCopy<Parameters<typeof serializeBlockToMarkdown>[0]>({
      getText: serializeBlockToMarkdown,
    });
    const runBlockMenuAction = useCallback(
      (entry: BlockMenuEntry) => {
        const current = blockMenuStateRef.current;
        if (!current.open) return;
        const { pos } = current;
        setBlockMenuState(CLOSED_BLOCK_MENU_STATE);
        if (entry.kind === "turn-into") {
          if (entry.id !== blockMenuCurrent(editor?.state.doc, pos))
            turnBlockInto(editor, pos, entry.id);
          return;
        }
        switch (entry.id) {
          case "duplicate":
            duplicateBlock(editor, pos);
            return;
          case "delete":
            deleteBlock(editor, pos);
            return;
          case "copy-markdown": {
            const block = editor?.state.doc.nodeAt(pos);
            if (block) void copyMarkdown(block);
            return;
          }
        }
      },
      [editor, copyMarkdown],
    );

    useEffect(() => {
      blockInsertRef.current = (pos) => insertBlockAfterCore(editor, pos);
      blockMenuOpenRef.current = openBlockMenu;
    }, [editor, openBlockMenu]);

    const insertImageAtSlash = useCallback((view: EditorView, pos: number) => {
      void pickAndInsertImages(view, pos, pasteContextRef.current);
    }, []);

    const runSlashCommand = useCallback(
      (id: SlashCommandId) => {
        runSlashCommandCore(
          editor,
          id,
          slashStateRef.current,
          publishSlashState,
          insertImageAtSlash,
        );
      },
      [editor, insertImageAtSlash, publishSlashState],
    );

    useEffect(() => {
      slashCommandRunnerRef.current = runSlashCommand;
    }, [runSlashCommand]);

    // Where a search line jump lands. Same shape as the heading jump in
    // OutlinePanel: two frames for the editor's decorations to settle, then
    // apply — and if the document has no block to reveal yet (a collaborative
    // doc still filling in), keep one update listener rather than dropping the
    // jump. Applied once per nonce.
    //
    // Reporting back is what makes it once. A version switch unbinds the Y.Doc
    // and unmounts this editor (useEngineDoc drops `doc` while the reopen
    // runs), and the instance that replaces it has no memory of having applied
    // anything — a target still held above would land a second time, on a
    // document the reader did not search. The caller retires it instead.
    // The flash is deliberately not torn down here, unlike the heading seam.
    // Reporting the jump retires the target, which re-runs this effect — a
    // cleanup that cancelled the flash would erase the highlight in the frame
    // it was drawn. revealDocPosition's own timer owns it, and a second jump
    // supersedes the first by token, so nothing is left behind.
    useEffect(() => {
      if (!editor || !blockTarget) return;
      let applied = false;
      let firstFrame = 0;
      let secondFrame = 0;
      const applyTarget = () => {
        if (!scrollToBlock(editor, blockTarget)) return;
        applied = true;
        editor.off("update", applyTarget);
        onBlockTargetConsumed?.(blockTarget.nonce);
      };
      firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => {
          applyTarget();
          if (!applied) editor.on("update", applyTarget);
        });
      });
      return () => {
        cancelAnimationFrame(firstFrame);
        cancelAnimationFrame(secondFrame);
        editor.off("update", applyTarget);
      };
    }, [editor, blockTarget?.index, blockTarget?.nonce, onBlockTargetConsumed]);

    useEffect(() => {
      if (editor && !editor.isDestroyed)
        editor.view.dispatch(setCommentAnchors(editor.state, anchors));
    }, [editor, anchors]);

    useEffect(() => {
      if (!editor || editor.isDestroyed) return;
      editor.view.dispatch(setChangeMarks(editor.state, resolvedChangeMarks));
      setChangePopover((current) =>
        current && resolvedChangeMarks.some((m) => m.id === current.mark.id) ? current : null,
      );
    }, [editor, resolvedChangeMarks]);

    const reveal = useFileCommentReveal(workspaceId, path);
    const shownReveal = useRef(reveal?.token);
    useEffect(() => {
      if (!editor || !reveal || !comments || shownReveal.current === reveal.token) return;
      shownReveal.current = reveal.token;
      const range = findQuote(editor.state.doc, reveal.quote);
      if (!range) return;
      revealDocPosition(editor, range, () =>
        editor.view.dom.querySelector<HTMLElement>(`.${FLASH_CLASS}`),
      );
    }, [comments, editor, reveal]);

    const commentOnSelection = useCallback(() => {
      if (!editor) return;
      const { from, to } = editor.state.selection;
      const picked = quoteForSelection(editor.state.doc, from, to);
      if (!picked) return;
      editor.commands.setTextSelection(to);
      requestFileComment(workspaceId, path, { kind: "comment", quote: picked.quote });
    }, [editor, path, workspaceId]);

    useImperativeHandle(
      ref,
      () => ({
        // Synchronous on purpose. The page title's Enter handler calls this,
        // and Tiptap's focus command defers to the next frame, which let the
        // next character typed land in the title instead of the body.
        // ProseMirror scrolls only to a caret already inside the editor, so
        // the scroll request comes after focus.
        focus(position) {
          if (!editor || editor.isDestroyed) return;
          const { view } = editor;
          let selection = null;
          let matchedPoint = false;
          if (typeof position === "object" && position !== null) {
            const hit = view.posAtCoords({ left: position.x, top: position.y });
            if (hit) {
              selection = TextSelection.near(view.state.doc.resolve(hit.pos));
              matchedPoint = true;
            } else {
              selection = resolveFocusPosition(view.state.doc, "end");
            }
          } else {
            selection = resolveFocusPosition(view.state.doc, position);
          }
          if (selection) view.dispatch(view.state.tr.setSelection(selection));
          view.focus();
          if (!matchedPoint) view.dispatch(view.state.tr.scrollIntoView());
        },
        caret() {
          if (!editor || editor.isDestroyed || !editor.isFocused) return null;
          return editor.state.selection.head;
        },
        getMarkdown() {
          if (!editor) return value;
          // Escape literal `==` inside highlight marks before serializing so a
          // WYSIWYG highlight over text containing `==` saves as an unambiguous,
          // losslessly reversible `==a\=\=b==` (matches import-export.ts).
          return serializeRichdocBody(escapeHighlightMarkdown(editor.getJSON()));
        },
        replaceMarkdown(markdown) {
          if (!editor || collabActive) return;
          const documentBefore = editor.state.doc;
          const selection = editor.state.selection.getBookmark();
          editor
            .chain()
            .setContent(markdownContent(markdown), {
              emitUpdate: false,
            })
            .command(({ tr }) => {
              tr.setMeta("addToHistory", false);
              return true;
            })
            .run();
          const documentAfter = editor.state.doc;
          const mappedSelection = selection
            .map(documentReplacementMap(documentBefore, documentAfter))
            .resolve(documentAfter);
          editor.view.dispatch(editor.state.tr.setSelection(mappedSelection));
        },
        // What a page held while this editor loaded: each line becomes a
        // paragraph at `at`, and the caret lands where it stood in `text`
        // (a UTF-16 offset, as a textarea counts).
        insertTypedText(text, caret, at = "start") {
          if (!editor || editor.isDestroyed || !editor.isEditable) return false;
          if (text === "") return true;
          const { view } = editor;
          const { doc, schema, tr } = view.state;
          const paragraphs = text
            .split("\n")
            .map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null));
          // An empty document's one empty paragraph gives way to the text.
          const empty =
            doc.childCount === 1 &&
            doc.firstChild!.type === schema.nodes.paragraph &&
            doc.firstChild!.content.size === 0;
          const from = at === "end" && !empty ? doc.content.size : 0;
          tr.replaceWith(from, empty ? doc.content.size : from, paragraphs);
          const size = paragraphs.reduce((sum, paragraph) => sum + paragraph.nodeSize, 0);
          markTypedPunctuation(tr, from, from + size);
          // Each paragraph before the caret's line is its text plus its two
          // boundaries; 1 enters the first paragraph.
          const lines = text.slice(0, caret).split("\n");
          const position = lines.reduce((sum, line) => sum + line.length + 2, from + 1) - 2;
          view.dispatch(tr.setSelection(TextSelection.create(tr.doc, position)));
          return view.state.doc.eq(tr.doc);
        },
      }),
      [collabActive, editor, value],
    );

    const visualBlocks = useSyncExternalStore(
      visualBlocksStore.subscribe,
      visualBlocksStore.getSnapshot,
    );

    const pickerView = editor ? editor.view : null;
    const copies = useCopyFor(
      editor,
      collaborationExtensions,
      workspaceId,
      path,
      !readOnly && !rewrite ? copySourceId : null,
    );

    return (
      <div
        className="dohc-tiptap-editor"
        data-collab-state={collab?.status ?? "local"}
        ref={containerRef}
      >
        {collab && collab.status !== "disabled" ? (
          <div className="dohc-editor-presence" role="status" aria-live="polite">
            <span className="dohc-editor-presence-dot" aria-hidden="true" />
            <span>
              {collab.synced
                ? collab.peerCount === 0
                  ? "Live · only you"
                  : `${collab.peerCount + 1} editing`
                : "Syncing…"}
            </span>
          </div>
        ) : null}
        {editor ? <FindReplaceBar editor={editor} /> : null}
        {editor ? <ReportFirstLine editor={editor} /> : null}
        {copies?.controls}
        {pullApart && editor && collaborationHistory && !readOnly && !rewrite ? (
          <NoteSlips
            key={JSON.stringify([workspaceId, path])}
            open={pullApart}
            editor={editor}
            history={collaborationHistory}
          />
        ) : null}
        {/* .dohc-editor-surface — not.dohc-tiptap-editor — is the CSS
         * container-query context for the outline/word-count grid trick.
         * Every position: fixed popover below (slash menu, block menu,
         * wikilink/@-mention/emoji pickers, link menu) must stay a sibling
         * of this wrapper, never a descendant: container-type makes an
         * element the containing block for fixed descendants too, which
         * would turn their view.coordsAtPos(...) viewport coordinates into
         * editor-pane-relative ones. See the comment on .dohc-editor-surface
         * in styles.css for the full mechanism. */}
        <div className="dohc-editor-surface">
          <EditorContent editor={editor} className="dohc-editor-content" />
          <OutlinePanel editor={editor} containerRef={containerRef} headingTarget={headingTarget} />
        </div>
        {editor && rewrite && collaborationHistory && !readOnly ? (
          <RewritePreview
            editor={editor}
            selection={rewrite}
            history={collaborationHistory}
            onClose={() => setRewrite(null)}
          />
        ) : null}
        {editor && chromeReady ? (
          <BubbleMenu
            editor={editor}
            className={`dohc-bubble-menu dohc-popover${linkMenuState.open ? " hidden" : ""}`}
            style={rewrite ? { display: "none" } : undefined}
            shouldShow={({ editor: instance }) =>
              !rewrite &&
              !linkMenuStateRef.current.open &&
              hasFormattableSelection(instance.state.selection)
            }
          >
            <SelectionToolbar
              editor={editor}
              onCopyFor={copies?.open}
              history={collaborationHistory}
              onRewrite={
                collaborationHistory && !readOnly ? () => startRewrite(editor.view) : undefined
              }
              onOpenLink={() =>
                setLinkMenuState(computeLinkMenuState(editor.view, undefined, positions))
              }
              {...(fileComments?.canComment ? { onComment: commentOnSelection } : {})}
            />
          </BubbleMenu>
        ) : null}
        {chromeReady ? (
          <CanvasTopLayer>
            <SlashCommandMenu
              state={slashState}
              view={pickerView}
              onSelect={runSlashCommand}
              onHover={(index) =>
                publishSlashState((current) =>
                  current.open ? { ...current, selected: index } : current,
                )
              }
              onDismiss={() => {
                if (editor && !editor.isDestroyed) dismissSlashCommand(editor.view);
              }}
            />
            <BlockMenu
              state={blockMenuState}
              view={pickerView}
              onSelect={runBlockMenuAction}
              onClose={closeBlockMenu}
            />
            <WikilinkPicker
              state={acState}
              files={knownFiles}
              view={pickerView}
              onDismiss={() => setAcState({ active: false })}
            />
            <WikilinkPicker
              state={mentionState}
              files={knownFiles}
              view={pickerView}
              mention
              onDismiss={() => setMentionState({ active: false })}
            />
            <EmojiPicker
              state={emojiState}
              view={pickerView}
              onDismiss={() => setEmojiState({ active: false })}
            />
            <LinkMenu
              editor={editor}
              state={linkMenuState}
              onDismiss={() => setLinkMenuState(CLOSED_LINK_MENU_STATE)}
              openWorkspaceLink={(target) => onOpenWorkspaceLinkRef.current?.(target)}
            />
            <UrlPasteOffer
              offer={urlOffer}
              view={pickerView}
              rowRef={urlOfferRowRef}
              onChoose={chooseUrlOffer}
              onUndo={undoUrlOffer}
              onDismiss={dismissUrlOffer}
            />
            <ChangeMarkPopover
              state={changePopover}
              onClose={closeChangePopover}
              onMouseEnter={clearChangeHoverClose}
              onMouseLeave={scheduleChangeHoverClose}
              onOpenMomentDiff={onOpenMomentDiff}
              onDismissMarks={onDismissChangeMarks}
            />
          </CanvasTopLayer>
        ) : null}
        {visualBlocks.map((block) =>
          createPortal(
            <VisualBlock
              language={block.language}
              source={block.text}
              workspaceId={workspaceId}
              debounceMs={block.language === "html-preview" ? 300 : 0}
              onEditSource={() => focusVisualBlockSource(editor?.view, block.id)}
            />,
            block.host,
            block.id,
          ),
        )}
      </div>
    );
  },
);

const MarkdownEditorCollabLoader = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditorCollabLoader(props, ref) {
    const [load, setLoad] = useState(currentCollaborationExtensionsLoad);

    useAsyncResponseEffect(
      () => (load.status === "loading" ? loadCollaborationExtensions() : null),
      {
        onSuccess: (extensions) => setLoad({ status: "ready", extensions }),
        onError: (error) => setLoad({ status: "failed", error: collaborationLoadError(error) }),
      },
      [load.status],
    );

    if (load.status === "failed") throw load.error;

    if (load.status === "loading") {
      return (
        <div
          className="dohc-tiptap-editor h-full"
          data-collab-state={props.collab?.status ?? "connecting"}
        >
          <PendingState layout="document" label="Loading editor…" className="pt-1.5" />
        </div>
      );
    }

    return <MarkdownEditorInner {...props} ref={ref} collaborationExtensions={load.extensions} />;
  },
);

// dohc edits only format-2 notes, and the engine rebuilds an older note from its file when it
// opens. A document that still reads as an older note gets this line, never an editor.
function OldNoteFormat() {
  return (
    <div
      className="flex min-h-48 flex-1 flex-col items-center justify-center px-6 text-center"
      data-testid="old-note-format"
      role="status"
    >
      <p className="max-w-md text-sm text-muted">
        This page uses an old note format, so dohc can't edit it here. dohc rebuilds it the next
        time you open it.
      </p>
    </div>
  );
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(
  function MarkdownEditor(props, ref) {
    if (props.collab?.ydoc) {
      if (!readsBodySequence(props.collab.ydoc)) return <OldNoteFormat />;
      return <MarkdownEditorCollabLoader {...props} ref={ref} />;
    }
    return <MarkdownEditorInner {...props} ref={ref} collaborationExtensions={null} />;
  },
);
