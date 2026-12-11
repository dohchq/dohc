import { hasPrimaryModifier } from "../shortcuts/shortcutRegistry";
import { extensionOf } from "./path";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
  redo,
  undo,
} from "@codemirror/commands";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json as jsonLanguage } from "@codemirror/lang-json";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { useEffect, useRef } from "react";

export type SourceCodePendingUndo = {
  token: number;
  restoredText: string;
  undoText: string;
};

const CODEMIRROR_THEME = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--dohc-bg)",
    color: "var(--dohc-ink)",
    fontSize: "13px",
  },
  ".cm-scroller": {
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  },
  ".cm-content": {
    minHeight: "100%",
    padding: "14px 0 80px",
    caretColor: "var(--dohc-ink)",
    cursor: "text",
  },
  ".cm-line": {
    padding: "0 16px",
    lineHeight: "1.58",
    cursor: "text",
  },
  ".cm-gutters": {
    backgroundColor: "var(--dohc-panel)",
    borderRight: "1px solid var(--dohc-line)",
    color: "var(--dohc-subtle)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--dohc-panel-2)",
    color: "var(--dohc-ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--dohc-line) 38%, transparent)",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--dohc-ink)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--dohc-accent) 24%, transparent)",
  },
  ".cm-foldGutter span": {
    color: "var(--dohc-subtle)",
  },
  ".cm-content[contenteditable=false]": {
    color: "var(--dohc-muted)",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

// The same palette as code blocks in documents (the .hljs-* rules in
// styles.css), from theme tokens, so code reads in both themes.
export const CODE_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: [tags.keyword, tags.tagName], color: "var(--dohc-ink)", fontWeight: "600" },
  { tag: [tags.string, tags.regexp], color: "var(--dohc-success)" },
  { tag: tags.comment, color: "var(--dohc-muted)", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--dohc-warning)" },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.function(tags.definition(tags.variableName)),
      tags.standard(tags.variableName),
    ],
    color: "var(--dohc-agent)",
  },
  { tag: [tags.attributeName, tags.meta], color: "var(--dohc-muted)" },
  { tag: tags.invalid, color: "var(--dohc-danger)" },
]);

function codeMirrorLanguage(path: string, language: string): Extension {
  const ext = extensionOf(path) || language.toLowerCase();
  if (ext === "json") return jsonLanguage();
  if (ext === "html" || ext === "htm") return html();
  if (ext === "css" || ext === "scss" || ext === "sass" || ext === "less") {
    return css();
  }
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx"].includes(ext)) {
    return javascript({
      jsx: ext === "jsx" || ext === "tsx",
      typescript: ext === "ts" || ext === "tsx",
    });
  }
  return [];
}

function readOnlyExtension(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

export function SourceCodeEditor(props: {
  testId: string;
  value: string;
  valueRevision: string | number;
  language: string;
  path: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  scrollLine?: number;
  pendingUndo?: SourceCodePendingUndo;
  onPendingUndoConsumed?: (token: number) => void;
  onFocus?: () => void;
  onScrollLineApplied?: () => void;
  onChange: (next: string) => void;
  onSave: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const historyCompartment = useRef(new Compartment()).current;
  const readOnlyCompartment = useRef(new Compartment()).current;
  const languageCompartment = useRef(new Compartment()).current;
  const onChangeRef = useRef(props.onChange);
  const onSaveRef = useRef(props.onSave);
  const onFocusRef = useRef(props.onFocus);
  const onScrollLineAppliedRef = useRef(props.onScrollLineApplied);
  const valueRef = useRef(props.value);
  const applyingRemoteValue = useRef(false);
  const appliedUndoToken = useRef<number | null>(null);

  valueRef.current = props.value;

  useEffect(() => {
    onChangeRef.current = props.onChange;
    onSaveRef.current = props.onSave;
    onFocusRef.current = props.onFocus;
    onScrollLineAppliedRef.current = props.onScrollLineApplied;
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: props.value,
        extensions: [
          lineNumbers(),
          foldGutter(),
          highlightActiveLineGutter(),
          historyCompartment.of(history()),
          drawSelection(),
          dropCursor(),
          rectangularSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          syntaxHighlighting(CODE_HIGHLIGHT_STYLE),
          EditorState.allowMultipleSelections.of(true),
          EditorState.tabSize.of(2),
          EditorView.lineWrapping,
          CODEMIRROR_THEME,
          readOnlyCompartment.of(readOnlyExtension(Boolean(props.readOnly))),
          languageCompartment.of(codeMirrorLanguage(props.path, props.language)),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...foldKeymap]),
          EditorView.domEventHandlers({
            focus() {
              onFocusRef.current?.();
              return false;
            },
            keydown(event) {
              if (
                hasPrimaryModifier(event, window.dohcDesktop?.platform) &&
                event.key.toLowerCase() === "s"
              ) {
                event.preventDefault();
                onSaveRef.current();
                return true;
              }
              return false;
            },
            // Edit > Undo and Redo run this editor's history, as its keys do.
            [EDIT_HISTORY_EVENTS.undo](event, view) {
              event.preventDefault();
              undo(view);
              return true;
            },
            [EDIT_HISTORY_EVENTS.redo](event, view) {
              event.preventDefault();
              redo(view);
              return true;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || applyingRemoteValue.current) return;
            onChangeRef.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    viewRef.current = view;
    if (props.autoFocus) view.focus();
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The editor is intentionally created once; reactive pieces are
    // reconfigured through compartments/effects below.
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const next = valueRef.current;
    const current = view.state.doc.toString();
    // Local onChange echoes do not change valueRevision. Accepted external
    // values do, so a delayed local echo cannot replace a newer CodeMirror
    // document. The revision also lets external text match an older local
    // snapshot without being mistaken for that snapshot's delayed echo.
    //
    // CodeMirror maps old history entries across an addToHistory=false
    // replacement. It does not discard them, so Undo after an authoritative
    // disk or peer revision can splice the old body into the accepted one.
    // Recreate the history field even when the accepted text is unchanged:
    // the revision, rather than a text difference, is the authority boundary.
    applyingRemoteValue.current = true;
    view.dispatch({
      ...(current === next ? {} : { changes: { from: 0, to: current.length, insert: next } }),
      effects: historyCompartment.reconfigure([]),
      annotations: Transaction.addToHistory.of(false),
    });
    view.dispatch({
      effects: historyCompartment.reconfigure(history()),
      annotations: Transaction.addToHistory.of(false),
    });
    applyingRemoteValue.current = false;
  }, [props.valueRevision, historyCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    const pendingUndo = props.pendingUndo;
    if (!view || !pendingUndo || props.readOnly) return;
    if (appliedUndoToken.current === pendingUndo.token) return;
    const current = view.state.doc.toString();
    if (current !== pendingUndo.restoredText) {
      appliedUndoToken.current = pendingUndo.token;
      props.onPendingUndoConsumed?.(pendingUndo.token);
      return;
    }
    appliedUndoToken.current = pendingUndo.token;
    applyingRemoteValue.current = true;
    view.dispatch({
      changes: {
        from: 0,
        to: current.length,
        insert: pendingUndo.undoText,
      },
      annotations: Transaction.addToHistory.of(false),
    });
    view.dispatch({
      changes: {
        from: 0,
        to: pendingUndo.undoText.length,
        insert: pendingUndo.restoredText,
      },
      annotations: isolateHistory.of("full"),
    });
    applyingRemoteValue.current = false;
    view.focus();
    props.onPendingUndoConsumed?.(pendingUndo.token);
  }, [props.pendingUndo, props.readOnly, props.onPendingUndoConsumed]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(readOnlyExtension(Boolean(props.readOnly))),
    });
  }, [props.readOnly, readOnlyCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.reconfigure(codeMirrorLanguage(props.path, props.language)),
    });
  }, [props.path, props.language, languageCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (props.scrollLine === undefined || !view) return;
    const lineNumber = Math.max(1, Math.min(props.scrollLine, view.state.doc.lines));
    const line = view.state.doc.line(lineNumber);
    view.focus();
    view.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    onScrollLineAppliedRef.current?.();
  }, [props.scrollLine]);

  return (
    <div
      ref={hostRef}
      data-testid={props.testId}
      className="dohc-code-editor min-h-0 flex-1"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) viewRef.current?.focus();
      }}
    />
  );
}
