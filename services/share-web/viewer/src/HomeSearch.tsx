import { workspaceWords } from "@dohc/interface-words/workspace";
import { BrowserSearch } from "@dohc/workspace-contracts/browser-search";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { fetchShareWeb } from "./apiVersion";
import { Icon } from "./icons";
import { versionMismatch } from "./viewFiles";
import { WORKSPACE_SEARCH_API } from "./workspacesWire";
import { ownerFilePath } from "./workspaceTarget";
import "./homeSearch.css";

const TYPING_PAUSE_MS = 250;
// The server's steady pace for one sign-in is two reads a second.
const BETWEEN_SEARCHES_MS = 500;
const BUSY_RETRY_MS = 2_000;
// The server waits a while itself before it says it is still preparing the home.
const PREPARING_RETRY_MS = 1_000;
// Several times what a home of 3,000 files took on a slow, busy disk.
const PREPARING_MS = 15 * 60_000;
// Longer than share-web waits for the relay, so its answer arrives first.
const REQUEST_MS = 20_000;
const MAX_QUERY = 512;

type Found = BrowserSearch["result"];
type Answer = { status: "failed" | "mismatch" | "unprepared" } | Found;
type State = { status: "idle" | "loading" } | Answer;

class RefusedError extends Error {}
class SignedOutError extends Error {}

async function search(
  accountId: string,
  workspaceId: string,
  query: string,
  signal: AbortSignal,
): Promise<Found | "busy" | "mismatch"> {
  const response = await fetchShareWeb(WORKSPACE_SEARCH_API, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]),
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ workspaceId, query }),
  });
  if (response.ok) {
    const answer = BrowserSearch.parse(await response.json());
    // Another account may have signed in since, and may own this home itself.
    if (answer.userId !== accountId || answer.workspaceId !== workspaceId) throw new RefusedError();
    return answer.result;
  }
  if (response.status === 401) throw new SignedOutError();
  if (response.status === 403 || response.status === 404) throw new RefusedError();
  if (await versionMismatch(response)) return "mismatch";
  return "busy";
}

/** Opens search with Ctrl+K or Cmd+K, unless a dialog is open or the page took the key. */
export function useSearchShortcut(enabled: boolean, open: () => void) {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    if (!enabled) return;
    const press = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.ctrlKey || event.metaKey)) return;
      if (event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [enabled]);
}

/** Finds pages in a home its owner has open. */
export function HomeSearch({
  accountId,
  workspaceId,
  opensFiles = true,
  onOpen,
  onClose,
  onSignedOut,
  onRefused,
}: {
  accountId: string;
  workspaceId: string;
  /** False where the home has more files than a browser opens, so a result has nowhere to lead. */
  opensFiles?: boolean;
  /** Called once the dialog is gone, so a question about unsaved work can open in its place. */
  onOpen(path: string): void;
  onClose(): void;
  onSignedOut(): void;
  /** The server gave this account no answer. The page finds out who is signed in. */
  onRefused(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    results = useRef<HTMLUListElement>(null),
    input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState(""),
    [attempt, setAttempt] = useState(0),
    [answered, setAnswered] = useState<{ query: string; answer: Answer } | null>(null);
  // Since when the server has been preparing this home, whatever the query. Cleared once it answers otherwise.
  const [preparingSince, setPreparingSince] = useState<number | null>(null);
  const preparing = useRef(preparingSince);
  preparing.current = preparingSince;
  const lastSent = useRef(-Infinity);
  const callbacks = useRef({ onSignedOut, onRefused });
  callbacks.current = { onSignedOut, onRefused };
  const query = typed.trim();
  // An answer shows only beside the query it is for, from the first render with a new one.
  const state: State = !query
    ? { status: "idle" }
    : answered?.query === query
      ? answered.answer
      : { status: preparingSince === null ? "loading" : "preparing" };
  // Selecting text can end outside the dialog, which must not close it.
  const pressedOutside = useRef(false);

  // Closing before the element leaves gives focus back to what opened it.
  useLayoutEffect(() => {
    const shown = dialog.current;
    shown?.showModal();
    return () => shown?.close();
  }, []);

  useEffect(() => {
    setAnswered(null);
    if (!query) {
      setPreparingSince(null);
      return;
    }
    const show = (answer: Answer) => setAnswered({ query, answer });
    const controller = new AbortController(),
      { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const send = async (retries: number) => {
      lastSent.current = performance.now();
      const answer = await search(accountId, workspaceId, query, signal).catch((error: unknown) =>
        error instanceof RefusedError || error instanceof SignedOutError ? error : "busy",
      );
      if (signal.aborted) return;
      if (answer === "busy" && retries > 0) {
        timer = setTimeout(() => void send(retries - 1), BUSY_RETRY_MS);
        return;
      }
      if (typeof answer === "object" && "status" in answer && answer.status === "preparing") {
        const since = preparing.current ?? performance.now();
        if (performance.now() - since < PREPARING_MS) {
          setPreparingSince(since);
          timer = setTimeout(() => void send(1), PREPARING_RETRY_MS);
          return;
        }
        setPreparingSince(null);
        return show({ status: "unprepared" });
      }
      setPreparingSince(null);
      if (answer === "busy") return show({ status: "failed" });
      if (answer === "mismatch") return show({ status: "mismatch" });
      if (answer instanceof Error) {
        show({ status: "failed" });
        if (answer instanceof SignedOutError) callbacks.current.onSignedOut();
        else callbacks.current.onRefused();
        return;
      }
      show(answer);
    };
    timer = setTimeout(
      () => void send(1),
      Math.max(TYPING_PAUSE_MS, lastSent.current + BETWEEN_SEARCHES_MS - performance.now()),
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [accountId, workspaceId, query, attempt]);

  const found = state.status === "ready" ? state.results : [];
  // Nothing matched only when the server says it looked everywhere.
  const note = words(state, query);
  const retry =
    state.status === "failed" ||
    state.status === "unprepared" ||
    (state.status === "ready" && !state.complete && !(state.truncated && found.length > 0)) ||
    (state.status === "ready" && state.indexBuilding);

  const move = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.nativeEvent.isComposing) return;
    const links = [...(results.current?.querySelectorAll("a") ?? [])];
    if (!links.length) return;
    event.preventDefault();
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    const next = at + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0) input.current?.focus();
    else links[Math.min(next, links.length - 1)]!.focus();
  };

  return (
    <div className="link-page cv-dialog">
      <dialog
        ref={dialog}
        className="home-search"
        aria-label={workspaceWords.search}
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
        onMouseDown={(event) => {
          pressedOutside.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (pressedOutside.current && event.target === event.currentTarget) onClose();
        }}
        onKeyDown={move}
      >
        <div className="home-search-field">
          <Icon name="search" />
          <input
            ref={input}
            autoFocus
            type="text"
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_QUERY}
            aria-label={workspaceWords.searchPlaceholder}
            placeholder={workspaceWords.searchPlaceholder}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
          <button className="icon-button" type="button" aria-label="Close" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        <div
          className="home-search-body"
          data-idle={!note || undefined}
          aria-busy={state.status === "loading"}
        >
          <div className="home-search-note">
            <span role="status">{note}</span>
            {retry && (
              <button
                className="handoff-button secondary"
                type="button"
                onClick={() => {
                  setAttempt((count) => count + 1);
                  input.current?.focus();
                }}
              >
                Try again
              </button>
            )}
          </div>
          {found.length > 0 && !opensFiles && (
            <p className="home-search-note">
              This home is too large to open in a browser. Open these pages in the dohc app.
            </p>
          )}
          {found.length > 0 && (
            <ul ref={results}>
              {found.map(({ path, title, snippet }) => {
                const body = (
                  <>
                    <span className="home-search-title">{title}</span>
                    <span>{path}</span>
                    {snippet && <span className="home-search-snippet">{snippet}</span>}
                  </>
                );
                return (
                  <li key={path}>
                    {opensFiles ? (
                      <a
                        className="home-search-hit"
                        href={ownerFilePath(workspaceId, path)}
                        onClick={(event) => {
                          if (event.button || event.metaKey || event.ctrlKey) return;
                          if (event.shiftKey || event.altKey) return;
                          event.preventDefault();
                          onClose();
                          onOpen(path);
                        }}
                      >
                        {body}
                      </a>
                    ) : (
                      <div className="home-search-hit">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </dialog>
    </div>
  );
}

function words(state: State, query: string): string {
  switch (state.status) {
    case "idle":
      return "";
    case "loading":
      return "Searching…";
    case "failed":
      return workspaceWords.searchFailed;
    case "preparing":
      return "Your server is still getting this home ready to search. A large home can take several minutes. Keep search open and it will search by itself.";
    case "unprepared":
      return "Your server has not finished getting this home ready, so nothing was searched. Try again later.";
    case "mismatch":
      return "This page does not match its server. Reload it, then search again.";
    case "off":
      return "Search is off because Show on phone is off for this home. Turn it on in the dohc phone app's Settings.";
    case "needs-text":
      return "Type at least one letter or number.";
    case "ready": {
      const count = state.results.length;
      if (state.indexBuilding) return workspaceWords.searchIndexing;
      if (state.truncated && count > 0)
        return "Showing the first matches. Add a word to narrow them.";
      if (!state.complete) return workspaceWords.searchIncomplete;
      if (count === 0) return workspaceWords.noSearchResults(query);
      return count === 1 ? "1 page" : `${count} pages`;
    }
  }
}
