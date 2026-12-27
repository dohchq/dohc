import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetPages, useDatasetMutation } from "dohc/app";
import { Cover } from "./covers";
import "./shelf.css";

type Book = {
  id: string;
  version: number;
  values: {
    Title: string;
    Author: string | null;
    Page: number;
    Pages: number;
    From: string | null;
  };
};

function firstBook(books: Book[]) {
  return (
    books.find(({ values: b }) => b.Page > 0 && b.Page < b.Pages) ??
    books.find(({ values: b }) => b.Page === 0) ??
    books[0]
  );
}

function Jacket({ book }: { book: Book }) {
  return (
    <span className="jacket">
      <Cover id={book.id} title={book.values.Title} author={book.values.Author} />
    </span>
  );
}

function Shelf({ books, reload }: { books: Book[]; reload: () => void }) {
  const [selection, select] = useState(() => firstBook(books).id);
  const selected = books.find((b) => b.id === selection) ?? firstBook(books);
  const { Page, Pages, Title, Author, From } = selected.values;
  const [draft, edit] = useState<{ book: Book; page: string } | null>(null);
  const progress = useDatasetMutation("moveBookmark");
  const opener = useRef<HTMLButtonElement>(null);
  const changed =
    draft && (draft.book.id !== selected.id || draft.book.version !== selected.version);
  function close() {
    edit(null);
    progress.discardPending();
    requestAnimationFrame(() => opener.current?.focus());
  }
  async function save() {
    if (!draft || progress.pending) return;
    try {
      if (progress.uncertain) await progress.retry();
      else
        await progress.mutate({
          id: draft.book.id,
          expectedVersion: draft.book.version,
          values: { Page: Number(draft.page) },
        });
      close();
    } catch {
      // Keep the draft. The hook retains the original key for an uncertain write.
    }
    reload();
  }
  return (
    <main>
      <div className="rack">
        <div className="books" role="group" aria-label="Choose a book">
          {books.map((book) => (
            <button
              key={book.id}
              aria-label={book.values.Title}
              aria-pressed={selected.id === book.id}
              disabled={!!draft}
              onClick={() => select(book.id)}
            >
              <Jacket book={book} />
            </button>
          ))}
        </div>
      </div>
      <section>
        <div className="single">
          <Jacket book={selected} />
        </div>
        <div className="details" aria-live="polite">
          <div className="state">
            <svg viewBox="0 0 12 16" width="11" height="14" aria-hidden="true">
              <path fill="currentColor" d="M1 1h10v14l-5-3.5L1 15z" />
            </svg>
            {Page === Pages ? "Finished" : Page ? "Now reading" : "To read"}
          </div>
          <h1>{Title}</h1>
          {Author && <p>{Author}</p>}
          {From && <p className="from">{From}</p>}
        </div>
        <div className="progress">
          {draft ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !progress.pending) close();
              }}
            >
              {!progress.uncertain && changed ? (
                <p role="alert">
                  This book changed in the list.{" "}
                  {draft.book.id === selected.id && `It’s on page ${Page} now. `}Your entry was{" "}
                  {draft.page}.
                </p>
              ) : (
                <label>
                  Page{" "}
                  <input
                    autoFocus
                    onFocus={(e) => e.target.select()}
                    type="number"
                    inputMode="numeric"
                    required
                    min="0"
                    max={Pages}
                    step="1"
                    value={draft.page}
                    disabled={progress.pending || progress.uncertain}
                    onChange={(e) => edit({ ...draft, page: e.target.value })}
                  />{" "}
                  of {Pages}
                </label>
              )}
              {progress.error && (!changed || progress.uncertain) && (
                <p role="alert">
                  {progress.uncertain
                    ? "Save unconfirmed. Retry the same change or check the list."
                    : progress.error.message}
                </p>
              )}
              <div className="actions">
                <button type="button" onClick={close} disabled={progress.pending}>
                  {changed || progress.uncertain ? "Close" : "Cancel"}
                </button>
                {(!changed || progress.uncertain) && (
                  <button type="submit" disabled={progress.pending}>
                    {progress.pending ? "Saving…" : progress.uncertain ? "Retry" : "Save"}
                  </button>
                )}
              </div>
            </form>
          ) : (
            <button
              className="bookmark"
              ref={opener}
              onClick={() => edit({ book: selected, page: String(Page) })}
            >
              <span>
                Page <strong>{Page}</strong> of {Pages}
              </span>
              <svg
                viewBox="0 0 20 20"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="m3 17 1-4L15 2l3 3L7 16zM12 5l3 3" />
              </svg>
              <span className="line">
                <span style={{ width: `${(Page / Pages) * 100}%` }} />
              </span>
            </button>
          )}
        </div>
      </section>
    </main>
  );
}

function Nightstand() {
  const { data, error, reload } = useDatasetPages<{ rows: Book[]; nextCursor: unknown }>(
    "listBooks",
  );
  const books = data?.flatMap((page) => page.rows);
  return (
    <>
      {error && (
        <p className="message" role="alert">
          {error.message} <button onClick={reload}>Reload</button>
        </p>
      )}
      {books?.length ? (
        <Shelf books={books} reload={reload} />
      ) : (
        !error && (
          <p className="message" role="status">
            {books ? "Add a book to Books in your reading list." : "Opening the shelf…"}
          </p>
        )
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Nightstand />
  </AppProvider>,
);
