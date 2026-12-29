import { collectionWords } from "@dohc/interface-words/collections";
import { sharingWords } from "@dohc/interface-words/sharing";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { ConfirmWords } from "./ConfirmDialog";
import { CopyWork } from "./CopyWork";
import type { ListChange, ListChanges } from "./listChanges";

/** What a list in the owner's home keeps its unsent changes in, and how it asks before one is sent. */
export type KeptLists = {
  lists: ListChanges;
  ask(words: ConfirmWords): Promise<boolean>;
  /** Takes an open question away, as a no. Whoever sees the page next may be someone else. */
  dropQuestion(): void;
};
export const KeptListsContext = createContext<KeptLists | null>(null);
export const useKeptLists = () => useContext(KeptListsContext);

const nothing = () => () => {},
  none = () => null;
/** The kept changes as they are now, or null where nothing is kept. */
export const useListChanges = (lists: ListChanges | null) =>
  useSyncExternalStore(lists?.subscribe ?? nothing, lists?.snapshot ?? none);

/** Every kept change says beforehand what loses it. */
const KEPT_ONLY =
  "Kept only while this page stays open. Reloading, leaving this page or signing out in this browser loses it.";
export const DELETED =
  "Unsent list changes in this tab were deleted because this browser is no longer signed in.";
export const ACCOUNT_UNCHECKED =
  "dohc could not check who is signed in, so it didn't send this. Try again.";

const held = (count: number) =>
  count === 1
    ? "1 list change in this tab hasn't been confirmed."
    : `${count} list changes in this tab haven't been confirmed.`;
const mayBeSaved = (count: number) =>
  count === 1 ? "It may already be saved." : "Some may already be saved.";
const typed = (typing: boolean) =>
  typing ? ["A list also has a change you haven't submitted. That goes too."] : [];
/** `typing`: a list also has a change that wasn't submitted. */
export const signOutWords = (count: number, typing: boolean): ConfirmWords => ({
  title: "Sign out?",
  body: [
    `${held(count)} Signing out deletes this tab's ${count === 1 ? "copy" : "copies"}. ${mayBeSaved(count)} Other tabs aren't checked.`,
    ...typed(typing),
  ],
  keep: "Cancel",
  discard: "Sign out",
});
export const leaveWords = (count: number, typing: boolean): ConfirmWords => ({
  title: "Leave this page?",
  body: [
    `${held(count)} Leaving this page loses ${count === 1 ? "it" : "them"}. ${mayBeSaved(count)}`,
    ...typed(typing),
  ],
  keep: "Cancel",
  discard: "Leave",
});
const SEND_UNCHECKED: ConfirmWords = {
  title: collectionWords.sendUncheckedTitle,
  body: [collectionWords.sendUncheckedBody],
  keep: "Cancel",
  discard: "Try again",
};
export const STOP_CHECKING: ConfirmWords = {
  title: sharingWords.discardListChange,
  body: [sharingWords.discardListBody],
  keep: "Cancel",
  discard: "Discard",
};

function reason({ kind, state, why }: ListChange): string {
  const what =
    why?.kind === "refused"
      ? why.code === "stale_record"
        ? "This row changed since it loaded."
        : why.code === "not_found"
          ? "This row is gone. Copy your value to keep it."
          : collectionWords.refused(why.message)
      : why?.kind === "rules"
        ? collectionWords.rulesReplaced
        : why?.kind === "history"
          ? collectionWords.historyChanged
          : collectionWords.notConfirmed;
  if (state !== "check") return what;
  return `${what} ${kind === "create" ? collectionWords.mayBeInList : collectionWords.mayHaveSaved}`;
}

/** What a change still being sent shows. One that takes a while says what would lose it, as a kept one does. */
function Saving() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 2_000);
    return () => clearTimeout(timer);
  }, []);
  return <p role="status">Saving…{slow && ` ${KEPT_ONLY}`}</p>;
}

/** An unsent change: what happened to it, and what the person can do. It never sends by itself. */
export function KeptChange({
  change,
  kept: { lists, ask },
  named,
  open,
  said,
  enter,
  onDiscard,
}: {
  change: ListChange;
  kept: KeptLists;
  /** Says which list and value it is, where its own record or form isn't on screen. */
  named?: boolean;
  /** Its form or editor is open around it, with its values and what sends them. */
  open?: boolean;
  /** The form or editor says what's wrong itself. */
  said?: boolean;
  /** Opens its form or editor again. */
  enter?: { label: string; run(): void; disabled: boolean };
  onDiscard?(): void;
}) {
  const { id, state, text } = change;
  const { paused, checking } = useListChanges(lists)!;
  const retry = async () => {
    if ((await lists.tryAgain(id)) === "ask" && (await ask(SEND_UNCHECKED)))
      // The yes is for this change as it is, so one entered again meanwhile isn't sent.
      if (lists.get(id)?.request === change.request) await lists.tryAgain(id, true);
  };
  const discard = async () => {
    if (state !== "refused" && state !== "saved" && !(await ask(STOP_CHECKING))) return;
    if (lists.get(id) !== change) return;
    if (await lists.discard(id)) onDiscard?.();
  };
  const what = change.kind === "create" ? collectionWords.newRecord : change.field;
  return (
    <div
      className="named-kept"
      role="group"
      aria-label={state === "saved" ? change.list : `Unsent change to ${change.list}`}
    >
      {named && (
        <p className="named-kept-name">{[change.list, what].filter(Boolean).join(" · ")}</p>
      )}
      {!open && text && <p className="named-kept-value">{text}</p>}
      {checking.has(id) ? (
        <p role="status">{sharingWords.checkingRecord}</p>
      ) : state === "saved" ? (
        <>
          <p role="status">{sharingWords.recordAlreadySaved}</p>
          <button type="button" className="handoff-button secondary" onClick={() => void discard()}>
            {sharingWords.acknowledgeRecord}
          </button>
        </>
      ) : state === "saving" ? (
        <Saving />
      ) : (
        <>
          {!said && <p role="alert">{reason(change)}</p>}
          <p>{KEPT_ONLY}</p>
          <div className="unsent-actions">
            {state === "unconfirmed" ? (
              <button
                type="button"
                className="handoff-button secondary"
                disabled={paused}
                onClick={() => void retry()}
              >
                Try again
              </button>
            ) : (
              enter && (
                <button
                  type="button"
                  className="handoff-button secondary"
                  disabled={paused || enter.disabled}
                  onClick={enter.run}
                >
                  {enter.label}
                </button>
              )
            )}
            {text && (
              <CopyWork
                text={text}
                label="Copy unsent change"
                failure="dohc could not copy this change. Select its text to copy it."
              />
            )}
            <button
              type="button"
              className="handoff-button secondary"
              disabled={paused}
              onClick={() => void discard()}
            >
              Discard
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** The unsent changes no list on screen shows, or why none can show yet. Null when there's nothing to say. */
export function useKeptSlot(kept: KeptLists, account: string | null) {
  const { lists } = kept;
  const { changes, shown, hidden, checkFailed } = useListChanges(lists)!;
  const mine = changes.filter((change) => change.accountId === account);
  if (!mine.length) return null;
  const pending = mine.filter((change) => change.state !== "saved").length;
  const label = pending === mine.length ? "Unsent list changes" : "List changes";
  if (hidden)
    return checkFailed ? (
      <div className="workspace-kept" role="group" aria-label={label}>
        <div className="named-kept">
          {pending ? (
            <p role="alert">
              dohc could not check who is signed in, so it hides your unsent list{" "}
              {pending === 1 ? "change. It is" : "changes. They are"} still in this tab.
            </p>
          ) : (
            <p role="alert">dohc could not check your account. Try again.</p>
          )}
          <div className="unsent-actions">
            <button
              type="button"
              className="handoff-button secondary"
              onClick={() => void lists.check()}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    ) : null;
  const elsewhere = mine.filter((change) => !shown.has(change.id));
  return elsewhere.length ? (
    <div className="workspace-kept" role="group" aria-label={label}>
      {elsewhere.map((change) => (
        <KeptChange key={change.id} change={change} kept={kept} named />
      ))}
    </div>
  ) : null;
}
