import { hasPrimaryModifier } from "../../shortcuts/shortcutRegistry";
import { isEditableEditor } from "./pmHelpers";
import { anchorSpan, anchoredSpan } from "./urlPaste";
import type { CollabPositions } from "./collabPositions";
import { isComposingKey, isMacContextClick } from "../ui/keys";
// The editor uses DohcLink. This plugin handles links in the editor.
//   - Cmd/Ctrl+K opens a popover: editing an existing link (selection or
//     cursor inside one) prefills its URL; a plain selection wraps in a new
//     link on confirm; an empty selection outside a link inserts the typed
//     URL as its own link text.
//   - Clicking a rendered link opens the same popover (edit/open/remove);
//     Cmd/Ctrl+click opens it directly instead.
//   - Pasting a single URL over a non-empty selection links the selection.

import { useEffect, useId, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { Extension, getMarkRange, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { Check, Copy, ExternalLink, Trash2 } from "lucide-react";
import {
  activateLinkHref,
  normalizeLinkUrl,
  openLink,
  workspaceLinkTarget,
  type WorkspaceLinkTarget,
} from "../linkActivation";
import {
  FLOATING_MENU_MAX_HEIGHT,
  floatingMenuBounds,
  resolveFloatingMenuPosition,
  useCloseOnScrollAway,
  type FloatingMenuPlacement,
} from "./floatingMenuPosition";

export type LinkMenuState =
  | { open: false }
  | {
      open: true;
      /** Range being edited: an existing link's full mark range, a plain
       *  text selection to wrap, or a collapsed cursor position to insert
       *  at (from === to). */
      from: number;
      to: number;
      resolve: (view: EditorView) => { from: number; to: number } | null;
      url: string;
      hasLink: boolean;
    };

const LINK_FORM_HEIGHT = 46;
const LINK_FORM_WITH_ERROR_HEIGHT = 68;

type LinkMenuPlace = {
  x: number;
  y: number;
  bottom: number | null;
  maxHeight: number;
  maxWidth?: number;
  placement: FloatingMenuPlacement;
};

function placeLinkMenu(view: EditorView, from: number, minHeight: number): LinkMenuPlace {
  try {
    const position = resolveFloatingMenuPosition({
      cursorRect: view.coordsAtPos(from),
      bounds: floatingMenuBounds(view.dom),
      menuWidth: 340,
      menuMaxHeight: 140,
      menuMinHeight: minHeight,
    });
    return { ...position, bottom: position.bottom ?? null };
  } catch {
    // Offscreen/jsdom editors cannot always resolve coordinates.
    return { x: 12, y: 40, bottom: null, maxHeight: FLOATING_MENU_MAX_HEIGHT, placement: "below" };
  }
}

export const CLOSED_LINK_MENU_STATE: LinkMenuState = { open: false };

function linkHrefAt(
  doc: {
    nodeAt(
      pos: number,
    ): { marks: ReadonlyArray<{ type: { name: string }; attrs: Record<string, unknown> }> } | null;
  },
  pos: number,
): string | null {
  const node = doc.nodeAt(pos);
  const mark = node?.marks.find((m) => m.type.name === "link");
  const href = mark?.attrs.href;
  return typeof href === "string" && href.length > 0 ? href : null;
}

/** Pure-ish state builder shared by the keyboard shortcut, the bubble
 *  button, and the click plugin. Without an explicit range it derives one
 *  from the current selection: a non-empty selection is used as-is; an
 *  empty selection expands to the enclosing link's mark range, if any. */
export function computeLinkMenuState(
  view: EditorView,
  explicitRange?: { from: number; to: number },
  positions: CollabPositions | null = null,
): LinkMenuState {
  const { state } = view;
  const linkType = state.schema.marks.link;
  let from: number;
  let to: number;
  if (explicitRange) {
    ({ from, to } = explicitRange);
  } else {
    const selection = state.selection;
    from = selection.from;
    to = selection.to;
    if (selection.empty && linkType) {
      const existing = getMarkRange(state.doc.resolve(selection.from), linkType);
      if (existing) {
        from = existing.from;
        to = existing.to;
      }
    }
  }

  const href = linkHrefAt(state.doc, from);
  // A peer can replace the whole PM document. Pin the selected characters
  // (or a neighbour of the caret) just as we do for a pending URL paste.
  const { doc } = state;
  const caret = from === to;
  const after = caret && doc.resolve(from).nodeBefore?.isText;
  const start = after ? from - 1 : from;
  const end = caret && !after && doc.resolve(to).nodeAfter?.isText ? to + 1 : to;
  const text = doc.textBetween(start, end);
  const anchors =
    positions && text && end - start === text.length
      ? anchorSpan(positions, state, { from: start, to: end, text })
      : null;
  function resolve(current: EditorView) {
    if (current !== view || current.isDestroyed || !current.editable) return null;
    const next = current.state.doc;
    // An identical replacement can leave PM's document unchanged even
    // though the original Yjs characters have been deleted.
    if (!positions || !anchors) return next === doc ? { from, to } : null;
    const span = anchoredSpan(positions, current.state, anchors, text);
    if (
      !span ||
      span.from < 0 ||
      span.to > next.content.size ||
      span.to - span.from !== text.length ||
      !doc.slice(start, end).eq(next.slice(span.from, span.to))
    )
      return null;
    if (!caret) return span;
    const pos = after ? span.to : span.from;
    return { from: pos, to: pos };
  }

  return {
    open: true,
    from,
    to,
    resolve,
    url: href ?? "",
    hasLink: href != null,
  };
}

type OpenLinkMenuState = Extract<LinkMenuState, { open: true }>;

/** The page a link's own, unedited address names. That address is Markdown,
 *  so a relative one is a page beside this one. Text the person types into
 *  the menu is a web address instead. */
function ownPageTarget(state: OpenLinkMenuState, value: string): WorkspaceLinkTarget | null {
  return state.hasLink && value === state.url ? workspaceLinkTarget(value) : null;
}

/** Commits the popover's edited URL: extends/creates a link mark over an
 *  existing range, or — for a collapsed Cmd+K-with-no-selection case —
 *  inserts the URL itself as new linked text. Returns false (without
 *  mutating the doc) when the input doesn't normalize to a safe URL. */
export function applyLinkMenu(editor: Editor, state: OpenLinkMenuState, rawUrl: string): boolean {
  if (editor.isDestroyed) return false;
  // Applying a page link's own address keeps it as written.
  if (ownPageTarget(state, rawUrl)) {
    editor.commands.focus();
    return true;
  }
  const normalized = normalizeLinkUrl(rawUrl);
  if (!normalized) return false;

  const range = state.resolve(editor.view);
  if (!range) return false;
  const { from, to } = range;
  if (from === to) {
    editor
      .chain()
      .focus()
      .insertContentAt(from, {
        type: "text",
        text: normalized,
        marks: [{ type: "link", attrs: { href: normalized } }],
      })
      .setTextSelection(from + normalized.length)
      .run();
  } else {
    // A new destination drops the short spelling the file gave the old one.
    const link = editor.state.doc.nodeAt(from)?.marks.find((mark) => mark.type.name === "link");
    const attributes =
      link?.attrs.spelling && normalized === normalizeLinkUrl(state.url)
        ? { href: state.url }
        : { href: normalized, spelling: null };
    editor
      .chain()
      .focus()
      .setTextSelection({ from, to })
      .extendMarkRange("link")
      .setLink(attributes)
      .run();
  }
  return true;
}

export function removeLinkMenu(editor: Editor, state: OpenLinkMenuState): void {
  if (editor.isDestroyed) return;
  const range = state.resolve(editor.view);
  if (!range) return;
  editor.chain().focus().setTextSelection(range).extendMarkRange("link").unsetLink().run();
}

/** Standalone extension so MarkdownEditor.tsx only needs to add it to the
 *  extensions array — no editorProps/plugin-array surgery required for the
 *  shortcut itself. */
export function makeLinkMenuExtension({
  setState,
  positions,
}: {
  positions: CollabPositions | null;
  setState: Dispatch<SetStateAction<LinkMenuState>>;
}) {
  return Extension.create({
    name: "dohcLinkMenu",
    addKeyboardShortcuts() {
      const open = () => {
        if (!isEditableEditor(this.editor)) return false;
        setState(computeLinkMenuState(this.editor.view, undefined, positions));
        return true;
      };
      return { "Mod-k": open };
    },
  });
}

export function makeDocumentChangeAutolinkGuard(positions: CollabPositions) {
  return new Plugin({
    filterTransaction(tr) {
      if (positions.isShownChange(tr)) tr.setMeta("preventAutolink", true);
      return true;
    },
  });
}

/** Click-to-edit/open + paste-URL-over-selection, as a single ProseMirror
 *  plugin (added into MarkdownEditor's existing dohcDecorations plugin
 *  array) so both behaviors live at the plugin level, not editorProps. */
export function makeLinkMenuPlugin({
  positions = null,
  stateRef,
  setState,
  openWorkspaceLink,
}: {
  positions?: CollabPositions | null;
  stateRef: RefObject<LinkMenuState>;
  setState: Dispatch<SetStateAction<LinkMenuState>>;
  openWorkspaceLink?: (target: WorkspaceLinkTarget) => void;
}) {
  function activateReadOnlyLink(event: MouseEvent | KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return false;

    // A read-only document must keep links useful without allowing renderer
    // navigation. Consume every anchor first. Route known external protocols
    // through the audited bridge and relative paths through the workspace
    // resolver.
    const href = (anchor.getAttribute("href") ?? "").trim();
    return activateLinkHref(href, event, openWorkspaceLink);
  }

  return new Plugin({
    key: new PluginKey("dohc-link-menu"),
    view: () => ({
      update(view, previous) {
        if (!stateRef.current.open || previous.doc === view.state.doc) return;
        const menu = stateRef.current;
        const range = menu.resolve(view);
        setState((current) =>
          !current.open || current.resolve !== menu.resolve
            ? current
            : range
              ? { ...current, ...range }
              : CLOSED_LINK_MENU_STATE,
        );
      },
    }),
    props: {
      handleClick(view, pos, event) {
        if (!view.editable) return false;
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest("a[href]") as HTMLAnchorElement | null;
        if (!anchor) {
          if (stateRef.current.open) setState(CLOSED_LINK_MENU_STATE);
          return false;
        }

        const platform = window.dohcDesktop?.platform;
        if (isMacContextClick(event, platform)) return false;
        if (hasPrimaryModifier(event, platform)) {
          return activateLinkHref(anchor.getAttribute("href") ?? "", event, openWorkspaceLink);
        }

        event.preventDefault();
        const linkType = view.state.schema.marks.link;
        if (!linkType) return false;
        const range = getMarkRange(view.state.doc.resolve(pos), linkType) ?? { from: pos, to: pos };
        setState(computeLinkMenuState(view, range, positions));
        return true;
      },
      handlePaste(view, event) {
        if (!view.editable) return false;
        const { state } = view;
        if (state.selection.empty) return false;
        const linkType = state.schema.marks.link;
        if (!linkType) return false;

        const text = (event.clipboardData?.getData("text/plain") ?? "").trim();
        if (!text || /\s/.test(text)) return false;
        const normalized = normalizeLinkUrl(text);
        if (!normalized) return false;

        const { from, to } = state.selection;
        view.dispatch(state.tr.addMark(from, to, linkType.create({ href: normalized })));
        event.preventDefault();
        setState(CLOSED_LINK_MENU_STATE);
        return true;
      },
      handleDOMEvents: {
        click(view, event) {
          if (view.editable) return false;
          return activateReadOnlyLink(event);
        },
        auxclick(view, event) {
          if (view.editable || event.button !== 1) return false;
          return activateReadOnlyLink(event);
        },
        keydown(view, event) {
          if (view.editable) return false;
          if (event.key !== "Enter") return false;
          return activateReadOnlyLink(event);
        },
      },
    },
  });
}

export function LinkMenu({
  editor,
  state,
  onDismiss,
  openWorkspaceLink,
}: {
  editor: Editor | null;
  state: LinkMenuState;
  onDismiss: () => void;
  openWorkspaceLink: (target: WorkspaceLinkTarget) => void;
}) {
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const key = state.open ? state.resolve : null;

  useEffect(() => {
    if (!state.open) return;
    setValue(state.url);
    setInvalid(false);
    setCopied(false);
    const frame = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [key]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!state.open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || isComposingKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      editor?.commands.focus();
    }
    function onPointerDown(event: MouseEvent) {
      if (containerRef.current && event.composedPath().includes(containerRef.current)) return;
      onDismiss();
    }
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [state.open, onDismiss, editor]);

  useCloseOnScrollAway(
    containerRef,
    editor?.view ?? null,
    state.open ? state.from : null,
    onDismiss,
  );

  if (!state.open || !editor || !isEditableEditor(editor)) return null;
  const openState = state;

  function confirm() {
    if (!editor) return;
    if (!applyLinkMenu(editor, openState, value)) {
      setInvalid(true);
      return;
    }
    onDismiss();
  }

  function remove() {
    if (!editor) return;
    removeLinkMenu(editor, openState);
    onDismiss();
  }

  function copyUrl() {
    const target = pageTarget ? value : (normalizedPreview ?? value.trim());
    if (!target || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(target).then(
      () => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  }

  const normalizedPreview = normalizeLinkUrl(value);
  const pageTarget = ownPageTarget(openState, value);

  function open() {
    if (!pageTarget) return void openLink(value);
    onDismiss();
    openWorkspaceLink(pageTarget);
  }
  const place = placeLinkMenu(
    editor.view,
    state.from,
    invalid ? LINK_FORM_WITH_ERROR_HEIGHT : LINK_FORM_HEIGHT,
  );

  return (
    <div
      ref={containerRef}
      className="dohc-link-menu dohc-popover"
      data-placement={place.placement}
      style={{
        ...(place.placement === "above" && place.bottom != null
          ? { left: place.x, bottom: place.bottom }
          : { left: place.x, top: place.y }),
        maxWidth: place.maxWidth,
      }}
      onMouseDown={(event) => {
        // Let the input itself receive focus/caret; only block the editor
        // from stealing selection when clicking the surrounding chrome.
        if (event.target !== inputRef.current) event.preventDefault();
      }}
    >
      <div className="dohc-link-menu__row">
        <input
          ref={inputRef}
          type="text"
          inputMode="url"
          data-framed-input=""
          aria-label="Link address"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          className="dohc-link-menu__input"
          placeholder="Paste or type a URL"
          value={value}
          onChange={(event) => {
            setValue(event.currentTarget.value);
            setInvalid(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposingKey(event)) {
              event.preventDefault();
              confirm();
            }
          }}
        />
        <button
          type="button"
          className="dohc-link-menu__button"
          aria-label="Apply link"
          title="Apply link"
          disabled={!normalizedPreview && !pageTarget}
          onClick={confirm}
        >
          <Check size={13} aria-hidden />
        </button>
        {openState.hasLink ? (
          <button
            type="button"
            className="dohc-link-menu__button"
            aria-label="Copy URL"
            title={copied ? "Copied" : "Copy URL"}
            disabled={!normalizedPreview && !pageTarget}
            onClick={copyUrl}
          >
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          </button>
        ) : null}
        <button
          type="button"
          className="dohc-link-menu__button"
          aria-label="Open link"
          title="Open"
          disabled={!normalizedPreview && !pageTarget}
          onClick={open}
        >
          <ExternalLink size={13} aria-hidden />
        </button>
        {openState.hasLink ? (
          <button
            type="button"
            className="dohc-link-menu__button dohc-link-menu__button--danger"
            aria-label="Remove link"
            title="Remove link"
            onClick={remove}
          >
            <Trash2 size={13} aria-hidden />
          </button>
        ) : null}
      </div>
      {invalid ? (
        <div id={errorId} role="alert" className="dohc-link-menu__error">
          Enter a valid web or email link.
        </div>
      ) : null}
    </div>
  );
}
