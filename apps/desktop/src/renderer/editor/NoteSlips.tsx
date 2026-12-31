import { serializeRichdocBody } from "@dohc/ydoc-projection";
import { escapeHighlightMarkdown } from "@dohc/ydoc-projection/markdown-extensions";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { ArrowDown, ArrowUp, GripVertical, Scissors } from "lucide-react";
import { memo, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type * as Y from "yjs";
import { dialogPanel, Overlay } from "../Overlay";
import { useInWidget, WidgetMenuItems } from "../canvas/WidgetSettings";
import { basenameOf } from "../path";
import { animate } from "../reducedMotion";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { CopyButton } from "../ui/CopyButton";
import { GhostButton, IconButton, PrimaryButton } from "../ui/controls";
import { isComposingKey } from "../ui/keys";
import { serializeBlockToMarkdown } from "./blockControls";
import { leafText } from "./clipboardText";
import { useSlipDrag } from "./slipDrag";
import { canType, editSlip, gather, matchesNote, moveSlip, pullApart } from "./slipDraft";
import "./noteSlips.css";

type Note = { editor: Editor; history: Y.UndoManager; path: string };
type Session = Note & { original: ProseMirrorNode; first: number };

export function NoteSlips({ editor, history, path }: Note) {
  const [session, setSession] = useState<Session | null>(null);
  const visible = useContext(CanvasVisible);
  const inWidget = useInWidget();
  const available = useEditorState({
    editor,
    selector: ({ editor }) => {
      const { doc } = editor.state;
      return doc.childCount > 1 || (!!doc.firstChild && canType(doc.firstChild));
    },
  });
  if (session && (!visible || editor !== session.editor || history !== session.history))
    setSession(null);
  if (!visible || !inWidget || (!session && !available)) return null;

  return (
    <>
      <WidgetMenuItems
        order={-1}
        entries={[
          {
            id: "pull-apart",
            label: "Pull apart",
            title: "Rearrange paragraphs and preview the note",
            icon: <Scissors size={15} aria-hidden />,
            onSelect: () => {
              if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return;
              const { doc, selection } = editor.state;
              const first = Math.min(selection.$from.index(0), doc.childCount - 1);
              setSession({ editor, history, path, original: doc, first });
            },
          },
        ]}
      />
      {session && <Desk {...session} close={() => setSession(null)} />}
    </>
  );
}

// Ordinary prose reads like the note. Structured pieces show their Markdown
// without mounting another editor, following links or running embedded apps.
const Block = memo(function Block({ node }: { node: ProseMirrorNode }) {
  if (!canType(node)) {
    let source: string;
    try {
      source = serializeBlockToMarkdown(node).trimEnd();
    } catch {
      source = node.textBetween(0, node.content.size, "\n", leafText) || node.type.name;
    }
    return <code>{source}</code>;
  }
  const spans: ReactNode[] = [];
  node.forEach((child, pos) => {
    const marks = child.marks.map((mark) => mark.type.name).join(" ");
    spans.push(
      <span key={pos} data-marks={marks}>
        {child.text}
      </span>,
    );
  });
  return spans.length ? spans : <br />;
});

function current({ editor, history, original }: Session) {
  return (
    !editor.isDestroyed &&
    !history.doc.isDestroyed &&
    editor.isEditable &&
    editor.state.doc === original
  );
}

function Desk(session: Session & { close: () => void }) {
  const { editor, history, original, first, path, close } = session;
  const [slips, setSlips] = useState(() => pullApart(original));
  const [active, setActive] = useState(first);
  const [refused, setRefused] = useState(false);
  const [announcement, announce] = useState("");
  const valid = useEditorState({ editor, selector: () => current(session) });
  const stale = refused || !valid;
  const nextId = useRef(original.childCount);
  const preview = useRef<HTMLDivElement>(null);
  const focus = useRef<{ index: number; caret?: number } | null>({ index: first });
  const instructions = useId();
  const drag = useSlipDrag(slips, move);
  const { shown, lifted, list } = drag;
  const selected = shown.findIndex((slip) => slip.id === active);
  const dirty = !matchesNote(original, shown);
  const canGather = dirty && !stale && lifted === undefined;

  // Reparenting a focused piece can send focus to the document body. Keep
  // the caret through a keyboard move, and follow a cut to its tail.
  useLayoutEffect(() => {
    const request = focus.current;
    if (!request) return;
    focus.current = null;
    const row = list.current?.children[request.index];
    const field = request.caret !== undefined ? row?.querySelector("textarea") : null;
    const target = field ?? row?.querySelector("button");
    target?.focus({ preventScroll: true });
    if (field && request.caret !== undefined) field.setSelectionRange(request.caret, request.caret);
    target?.scrollIntoView?.({ block: "nearest" });
  }, [slips]);

  useLayoutEffect(() => {
    preview.current?.children[selected]?.scrollIntoView?.({ block: "nearest" });
  }, [active, selected, shown[selected]?.node]);

  function move(from: number, to: number, caret?: number) {
    const next = moveSlip(slips, from, to);
    if (next === slips) return;
    focus.current = { index: to, caret };
    setActive(slips[from]!.id);
    setSlips(next);
    announce(`Moved slip ${from + 1} to ${to + 1} of ${slips.length}.`);
  }

  function edit(index: number, field: HTMLTextAreaElement) {
    const pieces = editSlip(slips[index]!, field.value, field.selectionStart, nextId.current);
    const count = pieces.length - 1;
    if (count) {
      nextId.current += count;
      const before = field.value.slice(0, field.selectionStart);
      focus.current = { index: index + count, caret: before.length - before.lastIndexOf("\n") - 1 };
      setActive(pieces[count]!.id);
      announce(`Split into ${pieces.length} slips. ${slips.length + count} in all.`);
    }
    setSlips(slips.slice(0, index).concat(pieces, slips.slice(index + 1)));
  }

  function join(index: number) {
    const previous = slips[index - 1];
    const here = slips[index]!;
    if (!previous || !canType(previous.node) || here.node.type.name !== "paragraph") return;
    const { node } = previous;
    const combined = node.copy(node.content.append(here.node.content));
    focus.current = { index: index - 1, caret: node.content.size };
    setActive(previous.id);
    setSlips(slips.toSpliced(index - 1, 2, { ...previous, node: combined }));
    announce(`Joined slips ${index} and ${index + 1}.`);
  }

  function apply() {
    if (!canGather || !current(session) || editor.view.composing) return;
    const { view } = editor;
    const tr = gather(view.state, slips);
    const pos = slips.slice(0, selected).reduce((sum, slip) => sum + slip.node.nodeSize, 0);
    tr.setSelection(Selection.near(tr.doc.resolve(pos))).scrollIntoView();
    const previous = history.undoStack.at(-1);
    history.stopCapturing();
    try {
      view.dispatch(tr);
    } finally {
      history.stopCapturing();
    }
    // The live writer can reject a change. Keep the draft available to copy.
    if (history.undoStack.at(-1) === previous || !view.state.doc.eq(tr.doc)) {
      setRefused(true);
      return;
    }
    close();
    view.focus();
    const landed = view.nodeDOM(pos);
    if (landed instanceof HTMLElement)
      animate(
        landed,
        [
          { transform: "translateY(-6px)", opacity: 0.6 },
          { transform: "none", opacity: 1 },
        ],
        "move",
      );
  }

  return (
    <Overlay
      onClose={close}
      panelProps={{
        ...dialogPanel("Pull apart"),
        className: "dohc-slips dohc-elevated",
        "aria-describedby": instructions,
        onKeyDown: (event) => {
          if (isComposingKey(event)) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.stopPropagation();
            event.preventDefault();
            apply();
          }
        },
      }}
    >
      <header>
        <Scissors size={17} aria-hidden />
        <h2>Pull apart</h2>
        <span className="truncate text-muted" title={path}>
          {basenameOf(path)}
        </span>
        <span className="ml-auto shrink-0 text-muted">
          {shown.length === 1 ? "1 slip" : `${shown.length} slips`}
        </span>
      </header>
      <div className="slip-work">
        <div className="slip-desk">
          <p id={instructions}>
            Drag the numbered edge or press{" "}
            {window.dohcDesktop?.platform === "darwin" ? "Option" : "Alt"} + ↑ ↓ to move. Enter
            splits a slip.
          </p>
          <ol
            ref={list}
            {...drag.handlers}
            aria-label="Slips"
            data-dragging={lifted !== undefined || undefined}
          >
            {shown.map((slip, index) => {
              const { node, id } = slip;
              const number = index + 1;
              return (
                <li
                  key={id}
                  data-lifted={id === lifted || undefined}
                  data-active={id === active || undefined}
                  onFocus={() => setActive(id)}
                  onKeyDown={(event) => {
                    if (isComposingKey(event) || lifted !== undefined) return;
                    const field = event.target instanceof HTMLTextAreaElement ? event.target : null;
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                      if (field && !event.altKey) return;
                      event.preventDefault();
                      event.stopPropagation();
                      move(
                        index,
                        index + (event.key === "ArrowUp" ? -1 : 1),
                        field?.selectionStart,
                      );
                    } else if (event.key === "Backspace" && field && field.selectionEnd === 0) {
                      event.preventDefault();
                      join(index);
                    }
                  }}
                >
                  <div
                    className="slip-paper"
                    data-heading={node.type.name === "heading" || undefined}
                  >
                    <button
                      type="button"
                      aria-label={`Move slip ${number}`}
                      aria-describedby={instructions}
                      aria-pressed={id === active}
                      data-unsaved={(dirty && id === active) || undefined}
                      title="Drag to move or press ↑ or ↓"
                      className="slip-grip"
                      onPointerDown={(event) => {
                        setActive(id);
                        drag.start(event, index);
                      }}
                      onClick={() => setActive(id)}
                    >
                      <GripVertical aria-hidden size={16} />
                      {String(number).padStart(2, "0")}
                    </button>
                    {canType(node) ? (
                      <textarea
                        aria-label={`Slip ${number}`}
                        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                        data-framed-input=""
                        rows={1}
                        autoComplete="off"
                        readOnly={lifted !== undefined}
                        dir="auto"
                        placeholder="Blank line"
                        value={node.textContent}
                        onChange={(event) => edit(index, event.currentTarget)}
                      />
                    ) : (
                      <div className="slip-whole" dir="auto">
                        <small>Move only</small>
                        <Block node={node} />
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
        <section aria-label="Live preview" className="slip-sheet">
          <h3>Live preview</h3>
          <div ref={preview} tabIndex={0}>
            {shown.map(({ node, id }) => (
              <div
                key={id}
                dir="auto"
                data-level={node.type.name === "heading" ? node.attrs.level : undefined}
                data-active={id === active || undefined}
              >
                <Block node={node} />
              </div>
            ))}
          </div>
        </section>
      </div>
      <footer>
        <span className="sr-only" role="status">
          {announcement}
        </span>
        {stale ? (
          <>
            <span role="alert" className="mr-auto text-warning">
              {refused ? "Could not gather these slips." : "This note changed elsewhere."} Copy your
              draft before closing.
            </span>
            <CopyButton
              label="Copy draft"
              size="button"
              getText={() =>
                serializeRichdocBody(
                  escapeHighlightMarkdown({
                    type: "doc",
                    content: slips.map(({ node }) => node.toJSON()),
                  }),
                )
              }
            />
          </>
        ) : (
          <>
            <span>Slip {selected + 1}</span>
            <IconButton
              aria-label="Move up"
              disabled={selected <= 0 || lifted !== undefined}
              onClick={() => move(selected, selected - 1)}
            >
              <ArrowUp aria-hidden size={15} />
            </IconButton>
            <IconButton
              aria-label="Move down"
              disabled={selected === shown.length - 1 || lifted !== undefined}
              onClick={() => move(selected, selected + 1)}
            >
              <ArrowDown aria-hidden size={15} />
            </IconButton>
            <span className="slip-privacy">Your note stays as it is until you gather.</span>
          </>
        )}
        <GhostButton size="toolbar" className="ml-auto" onClick={close}>
          {stale ? "Close" : "Cancel"}
        </GhostButton>
        {!stale && (
          <PrimaryButton
            disabled={!canGather}
            title={
              window.dohcDesktop?.platform === "darwin" ? "Gather (⌘Enter)" : "Gather (Ctrl+Enter)"
            }
            onClick={apply}
          >
            Gather
          </PrimaryButton>
        )}
      </footer>
    </Overlay>
  );
}
