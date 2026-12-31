import type { Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import { useEditorState } from "@tiptap/react";
import { Check, ClipboardList, Copy as CopyIcon, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { dialogPanel, Overlay } from "../Overlay";
import { passageLeaf } from "../canvas/canvasPassage";
import { basenameOf } from "../path";
import { GhostButton, IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import type { BodySequenceModules } from "./collaborationExtensions";
import { bookPath, type Note } from "./copyForBook";
import { passages } from "./copyPassages";
import {
  prepareCopy,
  reviewCopies,
  toggleSent,
  type Action,
  type Book,
  type Copy,
  type Passage,
  type threads,
} from "./copyReceipt";
import { useCopyBook } from "./useCopyBook";
import "./copyFor.css";

const stamp = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

// Highlight just the change, with the full text on both sides still selectable.
function Words({ text, other }: { text: string; other?: string }) {
  if (!other || text === other) return <p dir="auto">{text}</p>;
  const a = Array.from(text);
  const b = Array.from(other);
  let start = 0;
  let end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  return (
    <p dir="auto">
      {a.slice(0, start).join("")}
      <mark>{a.slice(start, a.length - end).join("")}</mark>
      {a.slice(a.length - end).join("")}
    </p>
  );
}

function Stamp({ copy }: { copy: Copy }) {
  const when = copy.sent ?? copy.prepared;
  return (
    <span className="copy-stamp">
      {copy.sent ? "Marked sent" : "Prepared"} ·{" "}
      <time dateTime={when} title={when}>
        {stamp.format(new Date(when))}
      </time>
    </span>
  );
}

function Receipt({
  thread,
  live,
  selected,
  book,
  run,
}: {
  thread: ReturnType<typeof threads>[number];
  live: Passage | null;
  selected: Passage | null;
  book: Book;
  run: (action: Action) => void;
}) {
  const { history, latest, confirmed } = thread;
  const earlier = history.filter((copy) => copy !== latest && copy !== confirmed);
  const changed = !!live && live.text !== latest.text;
  const replacement = live ?? selected;
  const { audience } = latest;
  const copy = (passage: Passage) => run(prepareCopy(book, audience, passage, thread));
  return (
    <article aria-label={audience} className="copy-card" data-changed={changed || undefined}>
      <header>
        <strong dir="auto">{audience}</strong>
        {changed ? (
          <b>Changed</b>
        ) : !live ? (
          <b>Choose passage</b>
        ) : confirmed && confirmed !== latest ? (
          <b>Correction prepared</b>
        ) : (
          <span>Matches note</span>
        )}
      </header>
      {confirmed && confirmed !== latest && (
        <div>
          <Stamp copy={confirmed} />
          <Words text={confirmed.text} other={latest.text} />
        </div>
      )}
      <div>
        <Stamp copy={latest} />
        <Words text={latest.text} other={live?.text} />
        <div className="copy-actions">
          <GhostButton onClick={() => run(toggleSent(book, latest))}>
            {latest.sent ? (
              "Undo sent mark"
            ) : (
              <>
                <Check size={14} /> I sent this
              </>
            )}
          </GhostButton>
          {!latest.sent && latest === book.copies.at(-1) && (
            <GhostButton
              onClick={() =>
                run({
                  before: book,
                  after: book.copies.slice(0, -1),
                  feedback: "Preparation removed. Clipboard unchanged.",
                })
              }
            >
              Undo preparation
            </GhostButton>
          )}
          {live && !changed && (
            <SecondaryButton size="row" className="ml-auto" onClick={() => copy(live)}>
              Copy again
            </SecondaryButton>
          )}
        </div>
      </div>
      {!live && (
        <div className="text-muted">
          Couldn’t locate the exact passage.
          {!selected && " Select its replacement in the note, then choose Copy for…"}
        </div>
      )}
      {(changed || !live) && replacement && (
        <div className="copy-now">
          <span className="copy-stamp">{live ? "In the note now" : "Your new selection"}</span>
          <Words text={replacement.text} other={latest.text} />
          <SecondaryButton size="compact" onClick={() => copy(replacement)}>
            {live ? "Copy correction" : "Copy selection as correction"}
          </SecondaryButton>
        </div>
      )}
      {!!earlier.length && (
        <details>
          <summary>Earlier copies ({earlier.length})</summary>
          {earlier.map((copy, i) => (
            <div key={i}>
              <Stamp copy={copy} />
              <Words text={copy.text} />
            </div>
          ))}
        </details>
      )}
    </article>
  );
}

export default function CopyForDialog({
  editor,
  state,
  positions,
  note,
  close,
}: {
  editor: Editor;
  state: EditorState;
  positions: BodySequenceModules["editor"];
  note: Note;
  close: () => void;
}) {
  const [name, setName] = useState("");
  const [filter, setFilter] = useState("");
  const [shown, setShown] = useState(12);
  const input = useRef<HTMLInputElement>(null);
  const audience = name.trim();
  const stale = useEditorState({
    editor,
    selector: ({ editor }) => editor.state.doc !== state.doc,
  });
  const index = useMemo(() => passages(state, positions, passageLeaf), [state, positions]);
  const { selected, resolve } = index;
  const { book, restored, notice, feedback, busy, retry, run } = useCopyBook(
    note,
    index,
    () =>
      !editor.isDestroyed &&
      editor.isEditable &&
      !editor.view.composing &&
      editor.state.doc === state.doc,
  );
  const rows = useMemo(
    () => reviewCopies(book?.copies ?? [], resolve, restored),
    [book, resolve, restored],
  );
  const names = [...new Set(rows.map(({ thread }) => thread.latest.audience))].slice(0, 5);
  const oldSent = rows.filter((row) => row.oldSent);
  const changed = rows.filter((row) => row.needsReview).length;
  const search = filter.trim().toLocaleLowerCase();
  const matching = rows.filter(({ thread }) =>
    thread.latest.audience.toLocaleLowerCase().includes(search),
  );
  const previousRow =
    selected &&
    rows.find(
      ({ thread: { latest }, live }) =>
        live && latest.audience === audience && (live.anchor ?? live.place) === selected.place,
    );
  const previous = previousRow?.thread;
  const correction = previous && previous.latest.text !== selected?.text;
  const prepare = () => {
    if (!selected || !book || !audience || stale || busy) return;
    setFilter("");
    run(prepareCopy(book, audience, previousRow?.live ?? selected, previous));
  };
  return (
    <Overlay
      onClose={close}
      panelProps={{ ...dialogPanel("Copy for"), className: "copy-for dohc-elevated dohc-pop-in" }}
    >
      <header>
        <ClipboardList size={17} aria-hidden />
        <h2>Copy for…</h2>
        <span className="truncate text-muted">{basenameOf(note.path)}</span>
        <IconButton aria-label="Close" onClick={close}>
          <X size={15} />
        </IconButton>
      </header>
      <div className="copy-scroll">
        {stale && <p role="alert">The note changed during review. Close and select again.</p>}
        {book?.notice && <p role="status">{book.notice}</p>}
        {notice && <p role="status">{notice}</p>}
        <fieldset disabled={(busy && !!book) || stale}>
          {selected ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                prepare();
              }}
            >
              {previous && correction && (
                <>
                  <Stamp copy={previous.latest} />
                  <Words text={previous.latest.text} other={selected.text} />
                </>
              )}
              <span className="copy-stamp">{correction ? "In the note now" : "Selected text"}</span>
              <Words text={selected.text} other={previous?.latest.text} />
              <div className="copy-actions">
                <input
                  ref={input}
                  autoFocus
                  aria-label="Copy for"
                  placeholder="Crew, venue, Dad…"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
                <PrimaryButton type="submit" disabled={!audience || !book}>
                  <CopyIcon size={14} aria-hidden />
                  {correction ? "Copy correction" : previous ? "Copy again" : "Copy"}
                </PrimaryButton>
              </div>
              {names.length > 0 && (
                <div className="copy-actions">
                  {names.map((name) => (
                    <GhostButton
                      key={name}
                      onClick={() => {
                        setName(name);
                        input.current?.focus();
                      }}
                    >
                      <span className="truncate">{name}</span>
                    </GhostButton>
                  ))}
                </div>
              )}
            </form>
          ) : !rows.length && book && !book.notice ? (
            <p>Select words in this note, then choose Copy for… to prepare your first copy.</p>
          ) : null}
          {!!rows.length && book && (
            <section aria-label="Copies">
              {!!oldSent.length && (
                <div className="copy-followup">
                  <span>Marked sent with older text</span>
                  <strong>
                    {[...new Set(oldSent.map(({ thread }) => thread.latest.audience))].join(" · ")}
                  </strong>
                </div>
              )}
              <h3>
                {changed ? changed + " to review" : "Copies"} · {rows.length} total
              </h3>
              {(rows.length > 5 || filter) && (
                <input
                  type="search"
                  aria-label="Find an audience"
                  placeholder="Find an audience"
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.target.value);
                    setShown(12);
                  }}
                />
              )}
              {matching.slice(0, shown).map(({ thread, live }) => (
                <Receipt key={thread.number} {...{ thread, live, selected, book, run }} />
              ))}
              {!matching.length && <p>No matching audience.</p>}
              {matching.length > shown && (
                <GhostButton className="mt-2" onClick={() => setShown(shown + 12)}>
                  More copies ({matching.length - shown})
                </GhostButton>
              )}
            </section>
          )}
        </fieldset>
      </div>
      <footer>
        <div role={feedback?.error ? "alert" : "status"}>
          {busy ? "Checking…" : (feedback?.message ?? "Saves a receipt here. You send the text.")}
          {feedback?.error && !busy && (
            <GhostButton onClick={() => void retry()}>Check again</GhostButton>
          )}
        </div>
        {book?.hash ? (
          <GhostButton
            disabled={busy}
            onClick={() => {
              close();
              note.open({ kind: "file", path: book.path ?? bookPath(note) });
            }}
          >
            Open receipt
          </GhostButton>
        ) : (
          <span className="truncate text-muted">Receipt · {basenameOf(bookPath(note))}</span>
        )}
      </footer>
    </Overlay>
  );
}
