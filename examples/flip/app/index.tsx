import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetMutation, useDatasetQuery } from "dohc/app";
import { ChevronDown, Pencil, Plus, RefreshCw, Undo2, X } from "dohc/icons";
import { Editor } from "./Editor";
import { Paper, usePeek } from "./Paper";
import {
  display,
  nextMorning,
  other,
  type Card,
  type Deck,
  type Drawing,
  type Side,
} from "./model";
import "./flip.css";

function useClock(expires: number | null) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const wake = () => tick(Date.now());
    const midnight = new Date(now).setHours(24, 0, 0, 0);
    const deadline = expires && expires > now ? Math.min(midnight, expires) : midnight;
    const timer = window.setTimeout(wake, Math.max(1, deadline - Date.now()));
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, [expires, now]);
  return Math.max(now, Date.now());
}

function time(marked: number, now: number) {
  const date = new Date(marked);
  const today = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(undefined, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

function DeckIcon() {
  return (
    <svg
      className="deck"
      viewBox="0 0 34 34"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 10L21 4L28 24L10 30Z" fill="#ef9169" />
      <path d="M11 4L31 7L27 30L8 27Z" fill="#fff7db" />
      <path
        d="M14 16Q20 10 25 17L22 14M25 17L21 18M22 21Q16 25 13 19L16 20"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

type Draft = { original: Card | null; side: Side };

function Flip() {
  const [selected, select] = useState<string>();
  const [saved, remember] = useState<{ result: Deck; revision: number }>();
  const query = useDatasetQuery<Deck>("readCards", { id: selected });
  const write = useDatasetMutation<unknown, Deck>("saveCard");
  const [draft, edit] = useState<Draft>();
  const [problem, warn] = useState("");
  const leaf = useRef<HTMLButtonElement>(null);
  // Start on the last card used, then stay on this card even if another
  // placement saves a different one. Keep showing the first read while pinning.
  useEffect(() => {
    if (!selected && query.data?.card && query.revision !== null) {
      remember({ result: query.data, revision: query.revision });
      select(query.data.card.id);
    }
  }, [query.data, query.revision, selected]);
  const current =
    saved && (!query.data || saved.revision > (query.revision ?? -1)) ? saved.result : query.data;
  const card = current?.card;
  const now = useClock(card?.expires ?? null);
  const shown = card && display(card, now);
  const locked = write.pending || write.uncertain;
  const changed = !!(
    draft?.original &&
    (write.error?.refusal?.code === "stale_card" ||
      (current && (card?.id !== draft.original.id || card.version !== draft.original.version)))
  );

  function dismiss() {
    warn("");
    write.discardPending();
  }

  function close() {
    dismiss();
    edit(undefined);
    requestAnimationFrame(() => leaf.current?.focus({ preventScroll: true }));
  }

  async function submit(input?: object) {
    if (write.pending) return;
    warn("");
    if (input) {
      const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
      if (bytes > 65536) {
        warn(
          `This card uses ${bytes} bytes. The limit is 65,536 bytes. Undo some strokes and save again.`,
        );
        return;
      }
    }
    try {
      const reply = input ? await write.mutate(input) : await write.retry();
      if (!reply) return;
      remember(reply);
      select(reply.result.card!.id);
      if (draft || write.uncertain) close();
      if (selected === reply.result.card!.id) query.reload();
    } catch {
      // A lost reply can mean the mark landed. Keep the original request and key for Retry.
      query.reload();
    }
  }

  function save(drawing: Drawing) {
    const original = changed ? null : draft?.original;
    void submit({
      action: "draw",
      id: original?.id,
      version: original?.version ?? 0,
      ...drawing,
      nextMorning: nextMorning(Date.now()),
    });
  }

  async function mark(action: "mark" | "undo") {
    if (!card || locked) return;
    const now = Date.now();
    await submit({
      id: card.id,
      version: card.version,
      action,
      side: other(display(card, now).side),
      nextMorning: nextMorning(now),
    });
  }

  const peek = usePeek(shown?.side ?? 0, locked, () => mark("mark"));

  const message = write.uncertain ? (
    <div role="alert">
      Save unconfirmed.
      <button disabled={write.pending} onClick={() => void submit()}>
        Retry
      </button>
      <button
        disabled={write.pending}
        onClick={() => {
          close();
          remember(undefined);
          select(undefined);
          query.reload();
        }}
      >
        {draft ? "Close draft without retry" : "Check latest"}
      </button>
    </div>
  ) : problem || (write.error && !(changed && write.error.refusal?.code === "stale_card")) ? (
    <div role="alert">
      {problem || write.error?.message}
      <button aria-label="Dismiss" onClick={dismiss}>
        <X />
      </button>
    </div>
  ) : changed ? (
    <div role="alert">
      Card changed elsewhere. Save your drawing as a copy or cancel to see the latest.
    </div>
  ) : query.error ? (
    <div role="alert">
      {current ? "Couldn’t refresh cards." : "Couldn’t open cards."}
      <button onClick={query.reload}>Retry</button>
      {selected && (
        <button
          onClick={() => {
            remember(undefined);
            select(undefined);
          }}
        >
          Latest
        </button>
      )}
    </div>
  ) : null;

  if (draft)
    return (
      <Editor
        original={draft.original}
        initialSide={draft.side}
        defaultTitle={`Card ${(current?.deck.length ?? 0) + 1}`}
        changed={changed}
        locked={locked}
        message={message}
        cancel={close}
        save={save}
      />
    );

  if (!current || !card || !shown)
    return (
      <main className="waiting">
        {message ??
          (current ? (
            <button className="primary" onClick={() => edit({ original: null, side: 0 })}>
              Draw a card
            </button>
          ) : (
            <span role="status">Opening cards…</span>
          ))}
      </main>
    );

  const marked = !shown.reset && card.marked !== null;
  const next = shown.side ? card.front : card.back;
  return (
    <main className="viewer">
      <header>
        <div className="picker">
          <DeckIcon />
          <h1>{card.title}</h1>
          {current.deck.length > 1 && (
            <>
              <ChevronDown />
              <select
                aria-label="Choose a card"
                disabled={locked}
                value={card.id}
                onChange={(event) => {
                  dismiss();
                  remember(undefined);
                  select(event.target.value);
                }}
              >
                {current.deck.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        <button
          aria-label="Edit card"
          title="Edit card and morning reset"
          disabled={locked}
          onClick={() => {
            dismiss();
            edit({ original: card, side: shown.side });
          }}
        >
          <Pencil />
          <span>Edit</span>
        </button>
        <button
          className="primary"
          aria-label="New card"
          title="Draw a new card"
          disabled={locked}
          onClick={() => {
            dismiss();
            edit({ original: null, side: 0 });
          }}
        >
          <Plus />
          <span>New card</span>
        </button>
      </header>
      {message}
      <div className="table">
        <button
          ref={leaf}
          className="leaf"
          key={card.id}
          title="Tap to flip, or drag gently to peek"
          aria-label={`${card.title}, ${shown.label}. Flip to ${next}`}
          aria-describedby="status"
          aria-disabled={locked}
          data-side={shown.side ? "back" : "front"}
          onKeyDown={(event) => {
            if (event.repeat && event.key === "Enter") event.preventDefault();
          }}
          {...peek}
        >
          <Paper drawing={card} side={shown.side} />
        </button>
      </div>
      <footer>
        <div id="status" role="status">
          <span className="personal">Personal marker</span>
          {card.morning && !shown.reset && (
            <span className="morning" title="Returns to the front at 8 am">
              ↺ 8 am
            </span>
          )}
          {write.pending ? (
            "Saving…"
          ) : marked ? (
            <span className="marked" title={new Date(card.marked!).toLocaleString()}>
              Marked {time(card.marked!, now)}
            </span>
          ) : shown.reset && card.morning ? (
            "Reset at 8 am"
          ) : null}
          <span className="sr">{shown.label}</span>
        </div>
        {card.undoable && marked ? (
          <button
            className="undo"
            aria-label="Undo mark"
            disabled={locked}
            onClick={() => void mark("undo")}
          >
            <Undo2 />
            Undo
          </button>
        ) : (
          <button className="turn" disabled={locked} onClick={() => void mark("mark")}>
            <RefreshCw />
            Tap to flip
          </button>
        )}
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <Flip />
  </AppProvider>,
);
