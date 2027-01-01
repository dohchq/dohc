import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type EditorState, Selection } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { ArrowDown, ArrowUp, GripVertical, Mail, MailOpen, Printer, Scissors } from "lucide-react";
import { memo, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type * as Y from "yjs";
import { useExtraTools } from "../extraTools";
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
import { ParagraphExchange } from "./ParagraphExchange";
import { PaperSlips } from "./PaperSlips";
import { MAX_SLIPS } from "./paper/order";
import { useSlipDrag } from "./slipDrag";
import {
  canType,
  editSlip,
  gather,
  matchesNote,
  moveSlip,
  pullApart,
  type Slip,
} from "./slipDraft";
import { PrivatePaper, type OpenSlips, type SlipDesk } from "./useSlipHost";
import { slipMarkdown, useSlipRecovery } from "./useSlipRecovery";
import "./noteSlips.css";

type Note = { editor: Editor; history: Y.UndoManager };
type Session = Note & { state: EditorState; first: number };

export function NoteSlips({ editor, history, open }: Note & { open: OpenSlips }) {
  const pause = useRef<(() => void) | null>(null);
  useLayoutEffect(
    () => () => {
      pause.current?.();
      pause.current = null;
    },
    [editor, history, open],
  );
  const visible = useContext(CanvasVisible);
  const inWidget = useInWidget();
  const available = useEditorState({
    editor,
    selector: ({ editor }) => {
      const { doc } = editor.state;
      return doc.childCount > 1 || (!!doc.firstChild && canType(doc.firstChild));
    },
  });
  if (!visible || !inWidget || !available) return null;

  return (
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
            const session = { editor, history, state: editor.state, first };
            pause.current = open((desk) => <Desk {...session} {...desk} />);
          },
        },
      ]}
    />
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

function Preview({ shown, selected, title }: { shown: Slip[]; selected: number; title?: string }) {
  const preview = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    preview.current?.children[selected]?.scrollIntoView?.({ block: "nearest" });
  }, [selected, shown[selected]?.node]);
  return (
    <section aria-label={title ?? "Live preview"} className="slip-sheet">
      <h3>{title ?? "Live preview"}</h3>
      <div ref={preview} tabIndex={0}>
        {shown.map(({ node, id }, index) => (
          <div
            key={id}
            dir="auto"
            data-level={node.type.name === "heading" ? node.attrs.level : undefined}
            data-active={index === selected || undefined}
          >
            {title && (
              <small className="slip-position" dir="ltr">
                {id === index ? id + 1 : `${id + 1} → ${index + 1}`}
              </small>
            )}
            <Block node={node} />
          </div>
        ))}
      </div>
    </section>
  );
}

function current({ editor, history, state }: Session) {
  return (
    !editor.isDestroyed &&
    !history.doc.isDestroyed &&
    editor.isEditable &&
    editor.state.doc === state.doc
  );
}

function paperProblem(slips: Slip[]) {
  if (slips.length > MAX_SLIPS)
    return `This note has ${slips.length} slips. The limit for printing is ${MAX_SLIPS} slips.`;
  if (slips.length < 2 || slips.some(({ node }) => !canType(node) || !node.textContent.trim()))
    return "Paper slips are available for notes with at least two nonempty text paragraphs or headings and no other blocks.";
  return null;
}

function Desk(session: Session & SlipDesk) {
  const { editor, history, state, first, origin, paused, close } = session;
  const { doc: original } = state;
  const { path } = origin;
  const visible = useContext(CanvasVisible);
  const [slips, setSlips] = useState(() => pullApart(original));
  const [active, setActive] = useState(first);
  const [refused, setRefused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [announcement, announce] = useState("");
  const valid = useEditorState({ editor, selector: () => current(session) });
  const stale = paused || refused || !valid;
  const nextId = useRef(original.childCount);
  const paper = useContext(PrivatePaper);
  const [exchange, setExchange] = useState<File | number | "paper" | null>(null);
  // Turning Extra tools off leaves what is open to finish.
  const extra = useExtraTools() || exchange !== null;
  const lending = extra ? session.lending : undefined;
  const picker = useRef<HTMLInputElement>(null);
  const focus = useRef<{ index: number; caret?: number } | null>({ index: first });
  const instructions = useId();
  const drag = useSlipDrag(slips, move, visible && exchange === null);
  const { shown, lifted, list } = drag;
  const selected = shown.findIndex((slip) => slip.id === active);
  // A drag previews an order. Only dropping the slip changes the draft.
  const dirty = !matchesNote(original, slips);
  const clearDraft = useSlipRecovery(origin, history.doc, dirty ? slips : null);
  const canGather = dirty && !stale && !leaving && lifted === undefined;
  const canLend = !!lending && !dirty && !stale && !leaving && lifted === undefined;
  const paperHere =
    canLend &&
    lending.versionId === "main" &&
    !!paper &&
    paper.workspaceId === lending.workspaceId &&
    paper.path === lending.path &&
    slips.every(({ id }, index) => id === index);
  const paperHint = paperHere ? paperProblem(slips) : null;
  const canPrint = paperHere && !paperHint;
  const modifier = window.dohcDesktop?.platform === "darwin" ? "Option" : "Alt";

  // Reparenting a focused piece can send focus to the document body. Keep
  // the caret through a keyboard move, and follow a cut to its tail.
  useLayoutEffect(() => {
    if (!visible || exchange !== null) {
      focus.current = { index: selected };
      returnTo.current = null;
      return;
    }
    const request = focus.current;
    if (!request) return;
    focus.current = null;
    const row = list.current?.children[request.index];
    const field = request.caret !== undefined ? row?.querySelector("textarea") : null;
    const target = field ?? row?.querySelector("button");
    target?.focus({ preventScroll: true });
    if (field && request.caret !== undefined) field.setSelectionRange(request.caret, request.caret);
    target?.scrollIntoView?.({ block: "nearest" });
  }, [slips, visible, exchange]);

  useLayoutEffect(() => {
    if (leaving) keep.current?.focus();
  }, [leaving, visible]);

  function resume() {
    setLeaving(false);
    const row = list.current?.children[selected];
    const target =
      returnTo.current ?? row?.querySelector("textarea") ?? row?.querySelector("button");
    returnTo.current = null;
    target?.focus();
  }

  function requestClose() {
    if (lifted !== undefined) return drag.cancel();
    if (!dirty) return close();
    if (leaving) return resume();
    const target = document.activeElement;
    returnTo.current =
      target instanceof HTMLElement && list.current?.contains(target) ? target : null;
    setLeaving(true);
  }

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

  function finish() {
    clearDraft();
    close();
  }

  function apply() {
    if (canGather) commit(slips, selected);
  }

  function commit(pieces: Slip[], at: number) {
    if (stale || !current(session) || editor.view.composing) return;
    const { view } = editor;
    const tr = gather(view.state, pieces);
    const pos = pieces.slice(0, at).reduce((sum, slip) => sum + slip.node.nodeSize, 0);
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
    finish();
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

  // A warm canvas keeps the draft, never its portal or its keyboard handler.
  if (!visible) return null;
  if (exchange === "paper" && canPrint)
    return (
      <PaperSlips
        key={paper.channelId}
        paper={paper}
        source={lending}
        doc={history.doc}
        original={original}
        slips={slips}
        current={() => current(session)}
        back={() => setExchange(null)}
        commit={commit}
        preview={(shown, title) => (
          <Preview key={title} shown={shown} selected={-1} title={title} />
        )}
      />
    );
  if (exchange === "paper") setExchange(null);
  else if (lending && exchange !== null)
    return (
      <ParagraphExchange
        source={lending}
        state={state}
        exchange={exchange}
        draft={slips}
        dirty={dirty}
        stale={stale}
        current={() => current(session)}
        back={() => setExchange(null)}
        close={close}
        commit={commit}
        preview={(shown, selected) => <Preview shown={shown} selected={selected} />}
      />
    );

  const copyDraft = (
    <CopyButton label="Copy draft" size="button" getText={() => slipMarkdown(slips)} />
  );
  return (
    <Overlay
      onClose={requestClose}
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
        {canPrint && (
          <GhostButton size="toolbar" onClick={() => setExchange("paper")}>
            <Printer size={15} aria-hidden /> Paper slips
          </GhostButton>
        )}
      </header>
      <div className="slip-work">
        <div className="slip-desk">
          <p id={instructions}>
            Drag the numbered edge or press {modifier} + ↑ ↓ to move. Enter splits a slip.
            {canLend && ` ${modifier} + Enter lends a paragraph.`}
            {paperHint && ` ${paperHint}`}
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
                  onFocus={() => {
                    setActive(id);
                    if (leaving) setLeaving(false);
                  }}
                  onKeyDown={(event) => {
                    if (isComposingKey(event) || lifted !== undefined) return;
                    const field = event.target instanceof HTMLTextAreaElement ? event.target : null;
                    if (
                      canLend &&
                      event.key === "Enter" &&
                      event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey
                    ) {
                      event.preventDefault();
                      event.stopPropagation();
                      setExchange(index);
                    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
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
                        aria-keyshortcuts={
                          canLend
                            ? "Alt+ArrowUp Alt+ArrowDown Alt+Enter"
                            : "Alt+ArrowUp Alt+ArrowDown"
                        }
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
        <Preview shown={shown} selected={selected} />
      </div>
      <footer>
        <span className="sr-only" role="status">
          {announcement}
        </span>
        {leaving ? (
          <>
            <span role="alert" className="mr-auto">
              Discard your draft? Your edits haven’t changed the note.
            </span>
            <GhostButton size="toolbar" className="text-danger" onClick={finish}>
              Discard
            </GhostButton>
            {copyDraft}
            <PrimaryButton ref={keep} onClick={resume}>
              Keep editing
            </PrimaryButton>
          </>
        ) : stale ? (
          <>
            <span role="alert" className="mr-auto text-warning">
              {paused
                ? "Editing stopped for this draft."
                : refused
                  ? "Could not gather these slips."
                  : "This note changed elsewhere."}{" "}
              Copy your draft before closing.
            </span>
            {copyDraft}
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
            {lending && lifted === undefined ? (
              <>
                {canLend && (
                  <GhostButton size="toolbar" onClick={() => setExchange(selected)}>
                    <Mail size={15} aria-hidden /> Lend a paragraph
                  </GhostButton>
                )}
                <GhostButton size="toolbar" onClick={() => picker.current?.click()}>
                  <MailOpen size={15} aria-hidden /> Bring back
                </GhostButton>
                <input
                  hidden
                  type="file"
                  accept=".json"
                  aria-label="Paragraph reply"
                  ref={picker}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    if (file) setExchange(file);
                  }}
                />
              </>
            ) : (
              <span className="slip-privacy">Your note stays as it is until you gather.</span>
            )}
          </>
        )}
        {!leaving && (
          <GhostButton size="toolbar" className="ml-auto" onClick={requestClose}>
            {stale ? "Close" : "Cancel"}
          </GhostButton>
        )}
        {!stale && !leaving && (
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
