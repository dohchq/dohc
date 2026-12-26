import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { Ended } from "./ChatChannel";
import { createPortal, flushSync } from "react-dom";
import { ConfirmDialog, type ConfirmWords } from "./ConfirmDialog";
import { HomeSearch, useSearchShortcut } from "./HomeSearch";
import { DohcMark, Icon } from "./icons";
import { MemberChats, MemberComments, useMemberListing, LISTING_FAILED } from "./MemberChats";
import {
  DELETED,
  KeptListsContext,
  leaveWords,
  signOutWords,
  useKeptLists,
  useKeptSlot,
  useListChanges,
} from "./KeptListChanges";
import { ListChanges } from "./listChanges";
import {
  CollectionList,
  CollectionTable,
  type Collection,
  type CollectionTarget,
} from "./NamedCollections";
import { Toast } from "./Toast";
import { UnsentEditsRow } from "./UnsentEdits";
import { LaunchFailure } from "./OpenSharedApp";
import { readDraft, writeDraft } from "./drafts";
import {
  filesFromAccumulator,
  folderFile,
  isMarkdown,
  type FileAccumulator,
  type ShareAccess,
  type SharedFile,
  type ViewMeta,
} from "./model";
import { forgetCanvases } from "./lastCanvas";
import { accountUser, namedRequest } from "./namedRecipient";
import { SignInForm, signInErrorMessage } from "./NamedSignIn";
import { navigate } from "./navigate";
import { WORKSPACES_PATH } from "./pages";
import { DEVICES_HASH } from "./workspacesWire";
import { RETRY_INITIAL_MS, RETRY_MAX_MS } from "./retry";
import {
  EpochFloorChangedError,
  FileTree,
  FileView,
  fileTitle,
  fileTree,
  loadCurrentState,
  loadLog,
  loadMeta,
  MAX_LOG_PAGES,
  StatePage,
  TooManyFilesError,
  useBlobPreviewCache,
  useNarrow,
  VersionMismatchError,
  VIEW_LOG_HOLD_MS,
  ViewResponseError,
  waitForRetry,
} from "./viewFiles";
import {
  ownerCanvasPath,
  ownerFilePath,
  viewSession,
  type WorkspaceTarget,
} from "./workspaceTarget";
import { WorkspaceList, WorkspacesOpening } from "./WorkspaceList";
import "./join.css";
import "./workspace.css";

type Canvas = typeof import("./OwnerCanvas").default;
let ownerCanvas: Promise<Canvas> | undefined;
// On its own, because Vite treats a `then` on an import as part of it, and a failed stylesheet would skip the handler.
const importCanvas = () => import("./OwnerCanvas");
/**
 * The canvas, or the page that says it didn't download. Someone reading files never loads it.
 * It is imported once: after a failed stylesheet, a second import would draw the canvas without one.
 */
const loadOwnerCanvas = () =>
  (ownerCanvas ??= importCanvas().then(
    (module) => module.default,
    () => CanvasNotLoaded,
  ));
// A browser can keep a failed import failed until the page reloads, so trying again here could not work.
// Unsent text stays off this page, which never learns whether someone else signed in since. A reload asks the server.
function CanvasNotLoaded({ kept }: { kept: ReactNode }) {
  return (
    <StatePage icon="alert" failed title="dohc could not open this canvas.">
      <p>Check your connection, then choose Reload.</p>
      <button className="handoff-button secondary" type="button" onClick={() => location.reload()}>
        Reload
      </button>
      {kept && <p>This tab keeps unsent edits. Reload shows them again.</p>}
    </StatePage>
  );
}
// The live editor loads only once a page opens for editing.
const MemberLivePage = lazy(() => import("./MemberLivePage"));
const DiscardDraft = lazy(() =>
  import("./DiscardDraft").then((module) => ({ default: module.DiscardDraft })),
);

type Account = { id: string; name: string };
type Files = {
  meta: ViewMeta;
  fileAccumulator: FileAccumulator;
  files: SharedFile[];
  nextCursor: number;
  epochLogFloor: number;
  // The member's level on each file, from the last read of the current files. A folder rule can change it.
  levels: ReadonlyMap<string, ShareAccess>;
};
type View =
  | { status: "loading" }
  | { status: "ready"; files: Files; resetting?: boolean }
  // Another account signed in on this browser, as in another tab.
  | { status: "other-account"; name: string }
  | { status: "refused" | "ended" | "too-large" | "load-failed" | "version-mismatch" };
// What the grant's own read and the account's session say after a refusal of the files.
// An open grant answers with its reach, which says whether the level changed.
type Confirmed = { open: ViewMeta } | "ended" | "signed-out" | "failed" | { other: string };
/** Leaves what's open, then signs out. `asked` when the person already agreed to lose what a list holds. */
export type SignOutThrough = (leave: () => void, asked: boolean) => void;
type Tab = "files" | "page" | "comments" | "chats";
type Side = "comments" | "chats";
const TABS: { id: Tab; label: string; panel: string }[] = [
  { id: "files", label: "Files", panel: "workspace-files" },
  { id: "page", label: "Page", panel: "workspace-main" },
  { id: "comments", label: "Comments", panel: "workspace-comments" },
  { id: "chats", label: "Chats", panel: "workspace-chats" },
];
// Beside the page on a wide screen, the open file's Comments or the Groups.
const SIDES = TABS.filter(
  (item): item is typeof item & { id: Side } => item.id === "comments" || item.id === "chats",
);
const BADGE = { view: "View only", comment: "Can comment", edit: "Can edit" } as const;
const LEVEL_RANK = { view: 0, comment: 1, edit: 2 } as const;
// The desktop's words for a members' level change (`levelChangedWords` in its membershipWords.ts).
function levelChangedWords(access: ShareAccess, by: string | null | undefined): string {
  const what = access === "view" ? "view only" : access;
  return by ? `${by} now lets members ${what}.` : `Members can now ${what}.`;
}
const SESSION_ENDED = "Your session ended. Sign in again to keep reading.";
const CHECK_FAILED = "dohc could not open this workspace. Check your connection.";
const SIGN_OUT_FAILED = "dohc could not sign you out. Retry sign-out.";
const SIGN_IN = `/account/sign-in?next=${encodeURIComponent(WORKSPACES_PATH)}`;
const SIGN_UP = `/account/sign-up?next=${encodeURIComponent(WORKSPACES_PATH)}`;
// On the page for another account, the control that signs out is Switch account.
const SWITCH_FAILED = "dohc could not sign you out. Choose Switch account to try again.";
const CHECK_CONNECTION = "Check your connection.";
// While the held read of the files fails, what shows is the last version that arrived. The desktop's words for an old list.
const DATED = "May be out of date",
  DATED_TITLE = "These are the last files dohc received.";
const FILES_BEHIND = "dohc could not update this workspace's files";
// As on the phone, a read that fails this many times in a row raises a toast, so the files never go out of date without a sign.
const BEHIND_REPORT_FAILURES = 3;
const refusedStatus = (error: unknown) =>
  error instanceof ViewResponseError && [401, 403, 404].includes(error.status);

/**
 * Live text that never reached the workspace, from a page that closed while the person could not keep editing it.
 * Each item names the account that wrote it, so another account signed in on the same tab never sees it.
 */
type Unsent = { id: number; accountId: string; path: string; text: string; discarded?: true };
const UNSENT_KEY = "unsent-edits";

// The tab's session storage keeps the text through a reload, as it keeps drafts. A discarded item stays only for its Undo.
function readUnsent(): Unsent[] {
  try {
    const stored: unknown = JSON.parse(readDraft(UNSENT_KEY) || "[]");
    return Array.isArray(stored)
      ? stored.filter(
          (item): item is Unsent =>
            typeof item?.id === "number" &&
            typeof item.accountId === "string" &&
            typeof item.path === "string" &&
            typeof item.text === "string",
        )
      : [];
  } catch {
    return [];
  }
}
function writeUnsent(list: readonly Unsent[]): void {
  const kept = list
    .filter((item) => !item.discarded)
    .map(({ id, accountId, path, text }) => ({ id, accountId, path, text }));
  writeDraft(UNSENT_KEY, kept.length ? JSON.stringify(kept) : "");
}

/** The file's name, or where another kept file has the same name, the fewest folders before it that tell the two apart. */
function shownPath(path: string, all: readonly { path: string }[]): string {
  const parts = path.split("/"),
    others = all.map((item) => item.path.split("/")).filter((other) => other.join("/") !== path);
  for (let count = 1; count < parts.length; count++) {
    const tail = parts.slice(-count).join("/");
    if (!others.some((other) => other.slice(-count).join("/") === tail)) return tail;
  }
  return path;
}

/**
 * One row per page in the page's flow, under its band, or on the page shown next, so it outlasts a lower level,
 * an ended membership or an ended session. A row opens in place to the text, with Copy, Download and Discard.
 */
function UnsentEdits({
  unsent,
  onDiscard,
  onUndo,
  onForget,
}: {
  unsent: readonly Unsent[];
  onDiscard(id: number): void;
  onUndo(id: number): void;
  onForget(id: number): void;
}) {
  return (
    <div className="workspace-kept">
      {unsent.map((item) => {
        const name = shownPath(item.path, unsent);
        if (item.discarded)
          return (
            <aside key={item.id} className="unsent-discarded" aria-label="Discarded edits">
              <p>Discarded your unsent edits to {name}.</p>
              <button
                type="button"
                className="handoff-button secondary"
                onClick={() => onUndo(item.id)}
              >
                Undo
              </button>
              <button
                className="icon-button"
                type="button"
                aria-label="Dismiss"
                title="Dismiss"
                onClick={() => onForget(item.id)}
              >
                <Icon name="x" />
              </button>
            </aside>
          );
        return (
          <UnsentEditsRow
            key={item.id}
            name={name}
            path={item.path}
            text={item.text}
            onDiscard={() => onDiscard(item.id)}
          />
        );
      })}
    </div>
  );
}

const COMPOSERS = ".chat-composer, .chat-read-only, .comment-composer";

/**
 * On a phone, toasts sit above the tab bar, and a warning stays until it is dismissed.
 * While a Group or Comments tab shows its composer, the corner rises above it, so it never covers what
 * the person writes or a kept draft's Copy and Discard.
 */
function useCornerAboveComposer(sidePanel: HTMLElement | null, corner: HTMLElement | null) {
  useEffect(() => {
    if (!sidePanel || !corner) return;
    let frame = 0,
      watched: Element | null = null;
    const sizes = new ResizeObserver(() => place());
    const measure = () => {
      frame = 0;
      // A tab out of view keeps its composer, hidden by `data-shown="false"` on it or an ancestor.
      const composer =
        [...sidePanel.querySelectorAll(COMPOSERS)].find(
          (node) => !node.closest('[data-shown="false"]'),
        ) ?? null;
      if (composer !== watched) {
        if (watched) sizes.unobserve(watched);
        if (composer) sizes.observe(composer);
        watched = composer;
      }
      if (composer)
        corner.style.bottom = `${document.documentElement.clientHeight - composer.getBoundingClientRect().top + 8}px`;
      else corner.style.removeProperty("bottom");
    };
    const place = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // A Group that opens or closes adds or removes its composer, and a tab change moves `data-shown`.
    const changes = new MutationObserver(place);
    changes.observe(sidePanel, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-shown"],
    });
    window.addEventListener("resize", place);
    place();
    return () => {
      cancelAnimationFrame(frame);
      changes.disconnect();
      sizes.disconnect();
      window.removeEventListener("resize", place);
      corner.style.removeProperty("bottom");
    };
  }, [sidePanel, corner]);
}

/**
 * A workspace member's page: its files, a page, and its Groups, at the member's level.
 * Its owner's page has the same. The list page links to both.
 */
export default function WorkspaceApp({ target }: { target: WorkspaceTarget | null }) {
  const [unsent, setUnsent] = useState<Unsent[]>(readUnsent);
  const unsentId = useRef(Math.max(0, ...unsent.map((item) => item.id)));
  const [toastSlot, setToastSlot] = useState<HTMLElement | null>(null);
  // The account confirmed signed in on this page. Kept edits show only while their own account is, so nobody at the
  // sign-in form or after a switch of account sees them. The tab keeps them until that account signs in again.
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const keep = useCallback(
    (accountId: string, path: string, text: string, discarded?: boolean) =>
      setUnsent((list) => [
        ...list,
        {
          id: ++unsentId.current,
          accountId,
          path,
          text,
          ...(discarded ? { discarded: true as const } : {}),
        },
      ]),
    [],
  );
  const discarded = (id: number, value: boolean) =>
    setUnsent((list) =>
      list.map((item) =>
        item.id !== id
          ? item
          : value
            ? { ...item, discarded: true }
            : { id: item.id, accountId: item.accountId, path: item.path, text: item.text },
      ),
    );
  const shown = unsent.filter((item) => item.accountId === signedIn);
  useEffect(() => writeUnsent(unsent), [unsent]);
  // Closing the tab loses the kept text or unsaved Collection edits, so the browser asks first while any remains.
  const [collectionDirty, setCollectionDirty] = useState(false);
  const collectionDirtyRef = useRef(false);
  const updateCollectionDirty = useCallback((dirty: boolean) => {
    collectionDirtyRef.current = dirty;
    setCollectionDirty(dirty);
  }, []);
  // The list changes submitted here and not confirmed yet. They outlive a list and a canvas, not this page.
  const [lists] = useState(() => new ListChanges());
  const [question, setQuestion] = useState<{
    words: ConfirmWords;
    answer(yes: boolean): void;
  } | null>(null);
  const keptLists = useMemo(
    () => ({
      lists,
      ask: (words: ConfirmWords) =>
        new Promise<boolean>((resolve) =>
          setQuestion((open) => {
            // One question at a time. An earlier one still open counts as a no.
            open?.answer(false);
            return { words, answer: resolve };
          }),
        ),
      dropQuestion: () =>
        setQuestion((open) => {
          open?.answer(false);
          return null;
        }),
    }),
    [lists],
  );
  const decide = (yes: boolean) => {
    question?.answer(yes);
    setQuestion(null);
  };
  // Set at once, not at the next render, so nothing is typed or sent in between.
  const page = useRef<HTMLDivElement>(null);
  const lock = useCallback((on: boolean) => page.current?.toggleAttribute("inert", on), []);
  const listChanges = useListChanges(lists)!.changes.length;
  const keptListChanges = useKeptSlot(keptLists, signedIn);
  const { hidden } = useListChanges(lists)!;
  useLayoutEffect(() => {
    if (hidden) keptLists.dropQuestion();
  }, [hidden, keptLists]);
  // A page out of view keeps none of them on it, since whoever comes back may be someone else.
  useEffect(() => {
    const hide = () =>
        flushSync(() => {
          keptLists.dropQuestion();
          lists.hide();
        }),
      back = () => lists.back(),
      turned = () => (document.visibilityState === "hidden" ? hide() : back());
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", back);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", turned);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", back);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", turned);
    };
  }, [lists, keptLists]);
  const holding = unsent.some((item) => !item.discarded) || collectionDirty || listChanges > 0;
  useEffect(() => {
    if (!holding) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!collectionDirtyRef.current && !lists.warns() && !unsent.some((item) => !item.discarded))
        return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [holding, unsent, lists]);
  const keptText = shown.length ? (
    <UnsentEdits
      unsent={shown}
      onDiscard={(id) => discarded(id, true)}
      onUndo={(id) => discarded(id, false)}
      onForget={(id) => setUnsent((list) => list.filter((item) => item.id !== id))}
    />
  ) : null;
  const kept =
    keptText || keptListChanges ? (
      <>
        {keptText}
        {keptListChanges}
      </>
    ) : null;
  return (
    <KeptListsContext.Provider value={keptLists}>
      <div className="workspace-lock" ref={page}>
        <MemberEntry
          target={target}
          onUnsent={keep}
          onCollectionDirty={updateCollectionDirty}
          typing={collectionDirtyRef}
          lock={lock}
          onAccount={setSignedIn}
          toastSlot={toastSlot}
          kept={kept}
          holding={holding}
          nameFor={(path) => shownPath(path, shown)}
        />
      </div>
      {/* Toasts land at the window's bottom right. */}
      <div className="workspace-corner">
        <div className="toast-slot" ref={setToastSlot} />
      </div>
      {question && (
        <div className="link-page list-question">
          <ConfirmDialog
            key={question.words.title}
            words={question.words}
            cancel={() => decide(false)}
            confirm={() => decide(true)}
          />
        </div>
      )}
    </KeptListsContext.Provider>
  );
}

/** Signs the person in, then opens the workspace or the list of workspaces. */
function MemberEntry({
  target,
  onUnsent,
  onCollectionDirty,
  typing,
  lock,
  onAccount,
  toastSlot,
  kept,
  holding,
  nameFor,
}: {
  target: WorkspaceTarget | null;
  onUnsent(accountId: string, path: string, text: string, discarded?: boolean): void;
  onCollectionDirty(dirty: boolean): void;
  /** Whether a list has a change that wasn't submitted. */
  typing: { readonly current: boolean };
  /** Stops the page from taking any typing or presses, or lets it again. */
  lock(on: boolean): void;
  onAccount(id: string | null): void;
  toastSlot: HTMLElement | null;
  kept: ReactNode;
  /** The browser asks before this tab closes, for text or changes it still holds. */
  holding: boolean;
  nameFor(path: string): string;
}) {
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  const { lists, ask, dropQuestion } = useKeptLists()!;
  const { deleted } = useListChanges(lists)!;
  // Another account this browser is now signed in to, as from another tab.
  const [other, setOther] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (account === undefined) return;
    onAccount(account?.id ?? null);
    lists.setAccount(account?.id ?? null);
  }, [account, onAccount, lists]);
  const [pending, setPending] = useState<"account" | "sign-in" | "sign-out" | null>(
    target ? "account" : null,
  );
  const targetKey = target && JSON.stringify(target);
  const [error, setError] = useState<string | null>(null);
  // Only signing in on this page lands on a canvas. Someone who opens their list signed in gets the list.
  const [landing, setLanding] = useState(false);
  const request = useRef<AbortController | null>(null);
  const start = (work: "account" | "sign-in" | "sign-out") => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(work);
    setError(null);
    return controller;
  };
  const current = (controller: AbortController) =>
    !controller.signal.aborted && request.current === controller;
  const check = (controller = start("account")) => {
    void namedRequest("/api/account/session", controller.signal)
      .then((value) => {
        if (current(controller)) {
          setAccount(accountUser(value));
          setPending(null);
        }
      })
      .catch(() => {
        if (current(controller)) {
          setAccount(null);
          setPending(null);
          setError(CHECK_FAILED);
        }
      });
  };
  useEffect(() => {
    if (targetKey) check();
    return () => request.current?.abort();
  }, [targetKey]);
  // The canvas downloads while the account is checked. It is state, not `lazy`, because React holds a lazy
  // component back for up to 300 ms after its fallback, even one already downloaded.
  const opensCanvas = target?.kind === "owner" && target.canvas !== undefined;
  const [OwnerCanvas, setOwnerCanvas] = useState<Canvas | null>(null);
  useEffect(() => {
    if (opensCanvas) void loadOwnerCanvas().then((canvas) => setOwnerCanvas(() => canvas));
  }, [opensCanvas]);
  const signIn = (credentials: { email: string; password: string }) => {
    const controller = start("sign-in");
    lists.forgetDeleted();
    void namedRequest("/api/account/sign-in", controller.signal, credentials).then(
      () => {
        // Leaving the list for a canvas would make the browser ask about text this tab still holds.
        // Someone who came for their devices stays with them.
        setLanding(!holding && location.hash !== DEVICES_HASH);
        check(controller);
      },
      (reason: unknown) => {
        if (current(controller)) {
          setPending(null);
          setError(signInErrorMessage(reason));
        }
      },
    );
  };
  // What the server says when the page checks who is signed in. A sign-in or sign-out under way settles that itself.
  lists.onUser = (user) => {
    if (user?.id !== account?.id) dropQuestion();
    if (!account || pending !== null) return;
    if (user === null) sessionEnded();
    else setOther(user.id === account.id ? null : user.name);
  };
  /**
   * Signs out, once the person agreed to lose the list changes this tab holds. `through` leaves what's open first, and
   * hears whether that question already covered a list being edited. The changes go only once signing out worked.
   */
  const signingOut = useRef(0);
  const [closing, setClosing] = useState(false);
  // One at a time, however often it's pressed while the account is checked.
  const alone = async (work: () => Promise<void>) => {
    signingOut.current += 1;
    await work().finally(() => (signingOut.current -= 1));
  };
  const signOut = async (through?: SignOutThrough) => {
    if (!signingOut.current) await alone(() => askSignOut(through));
  };
  const askSignOut = async (through: SignOutThrough = (leave) => leave()) => {
    // What the person agreed to lose. After their yes the page is locked, so nothing joins it unseen.
    let agreed: ReadonlySet<unknown> | null = null;
    /** `then` runs in the same step as the last look at what's kept. */
    const agree = async (then: () => void): Promise<void> => {
      if (agreed) close(true);
      // Another account may have signed in since, and a sign-out would be theirs.
      const mine = !(lists.count || agreed) || (await lists.ready());
      close(false);
      if (!mine) {
        if (lists.unanswered) setError(SIGN_OUT_FAILED);
        return;
      }
      const requests = lists.snapshot().changes.map((change) => change.request);
      if (requests.every((request) => agreed?.has(request))) return then();
      if (!(await ask(signOutWords(requests.length, typing.current)))) return;
      agreed = new Set<unknown>(requests);
      return agree(then);
    };
    // Leaving a page can ask a question of its own, and someone else may have signed in by its answer.
    await agree(() => through(() => void alone(() => agree(leaveAccount)), agreed !== null));
  };
  const close = (on: boolean) => {
    lock(on);
    setClosing(on);
  };
  const leaveAccount = () => {
    const controller = start("sign-out");
    lists.pause(true);
    lock(true);
    void namedRequest("/api/account/sign-out", controller.signal, {}).then(
      () => {
        lists.clear();
        lists.forgetDeleted();
        lists.pause(false);
        lock(false);
        setOther(null);
        if (account) forgetCanvases(account.id);
        if (current(controller)) {
          setAccount(null);
          setPending(null);
        }
      },
      () => {
        lists.pause(false);
        lock(false);
        if (current(controller)) {
          setPending(null);
          setError(SIGN_OUT_FAILED);
        }
        // Only the answer may have been lost.
        void lists.check();
      },
    );
  };
  const sessionEnded = useCallback(() => {
    request.current?.abort();
    dropQuestion();
    setAccount(null);
    setOther(null);
    setPending(null);
    setError(SESSION_ENDED);
    // The page is refused, and only the server's word on the account deletes a change.
    if (lists.count) void lists.check();
  }, [lists, dropQuestion]);

  if (!target)
    return (
      <StatePage icon="unlink" title="This workspace link isn't valid.">
        <p>
          Open it again from your invitation or <a href={WORKSPACES_PATH}>your workspaces</a>.
        </p>
      </StatePage>
    );
  if (account === undefined)
    return target.kind === "list" ? <WorkspacesOpening /> : <WorkspaceOpening />;
  const hint =
    error === SESSION_ENDED
      ? SESSION_ENDED
      : target.kind === "member"
        ? "Use the account the owner invited."
        : target.kind === "owner"
          ? "Use the account that owns this workspace."
          : null;
  if (!account)
    return (
      <div className="state-page join-page">
        <span className="bar-mark">
          <DohcMark />
        </span>
        <main className="state">
          <div className="state-message">
            <span className="tile">
              <Icon name="users" size={20} />
            </span>
            <h1>
              {target.kind === "list"
                ? "Sign in to see your workspaces"
                : "Sign in to open this workspace"}
            </h1>
            {hint && <p>{hint}</p>}
            {deleted && <p role="status">{DELETED}</p>}
            <SignInForm
              busy={pending !== null}
              error={error === SESSION_ENDED || error === CHECK_FAILED ? null : error}
              onSignIn={signIn}
            />
            {target.kind === "list" && (
              <p className="join-aside">
                No password? <a href={SIGN_IN}>Sign in another way</a>
                <br />
                New to dohc? <a href={SIGN_UP}>Create an account</a>
              </p>
            )}
            {error === CHECK_FAILED && (
              <p className="join-error" role="alert">
                {CHECK_FAILED}{" "}
                <button
                  className="join-link"
                  type="button"
                  disabled={pending !== null}
                  onClick={() => check()}
                >
                  Try again
                </button>
              </p>
            )}
          </div>
        </main>
      </div>
    );
  if (other !== null)
    return (
      <StatePage icon="users" title={`This browser is now signed in as ${other}.`}>
        <p>Sign in as {account.name} to keep working here.</p>
        <button
          className="handoff-button secondary"
          type="button"
          disabled={pending === "sign-out"}
          onClick={() => void signOut()}
        >
          {pending === "sign-out" ? "Signing out…" : "Switch account"}
        </button>
        {error === SIGN_OUT_FAILED && <LaunchFailure role="alert" message={SWITCH_FAILED} />}
      </StatePage>
    );
  if (target.kind === "list")
    return (
      <WorkspaceList
        account={account}
        landing={landing}
        signingOut={closing || pending === "sign-out"}
        signOutError={error === SIGN_OUT_FAILED ? error : null}
        onSignOut={() => void signOut()}
        onSessionEnded={sessionEnded}
      />
    );
  if (target.kind === "owner" && target.canvas !== undefined) {
    if (!OwnerCanvas) return <WorkspaceOpening />;
    return (
      <OwnerCanvas
        key={`${account.id}\n${targetKey}`}
        workspaceId={target.workspaceId}
        asked={target.canvas}
        account={account}
        signingOut={closing || pending === "sign-out"}
        signOutError={error === SIGN_OUT_FAILED ? error : null}
        onSignOut={(through) => void signOut(through)}
        onSessionEnded={sessionEnded}
        onCollectionDirty={onCollectionDirty}
        onUnsent={(path, text, discarded) => onUnsent(account.id, path, text, discarded)}
        nameFor={nameFor}
        toastSlot={toastSlot}
        kept={kept}
      />
    );
  }
  return (
    <MemberWorkspace
      key={`${account.id}\n${targetKey}`}
      target={target}
      account={account}
      signingOut={closing || pending === "sign-out"}
      signOutError={error === SIGN_OUT_FAILED ? error : null}
      onSignOut={(through) => void signOut(through)}
      onSessionEnded={sessionEnded}
      onUnsent={(path, text, discarded) => onUnsent(account.id, path, text, discarded)}
      onCollectionDirty={onCollectionDirty}
      toastSlot={toastSlot}
      kept={kept}
      nameFor={nameFor}
    />
  );
}

/**
 * The workspace's files from the view routes, kept current by one held log read at a time.
 * `failures` counts the reads in a row that failed since the files last caught up, and `retry` reads again at once.
 * `recheck` reads the current files again at once, as when a file or Group the page shows has gone.
 * A refused read of the files ends the membership only once the grant's own read is refused too,
 * and the account's session still names `accountId`.
 */
function useMemberFiles(
  session: string,
  accountId: string,
  attempt: number,
  onSignedOut: () => void,
) {
  const [view, setView] = useState<View>({ status: "loading" });
  const [failures, setFailures] = useState(0);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;
  // Ends the current read or wait. With `reload`, the next step reads the current files.
  const interrupt = useRef<((reload: boolean) => void) | null>(null);
  useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    const current = async (step: AbortSignal): Promise<Files> => {
      const loaded = await loadCurrentState(session, step);
      return { ...loaded, files: filesFromAccumulator(loaded.fileAccumulator) };
    };
    // The file list can fail while the grant still opens, as when a rule change lands between two reads.
    // A refused grant may only mean that the account signed out, or that another account signed in.
    const confirm = async (): Promise<Confirmed> => {
      try {
        return { open: await loadMeta(session, signal) };
      } catch (error) {
        if (!refusedStatus(error)) return "failed";
      }
      return await whoIsHere();
    };
    const whoIsHere = async (): Promise<Exclude<Confirmed, { open: ViewMeta }>> => {
      try {
        const user = accountUser(await namedRequest("/api/account/session", signal));
        if (user === null) return "signed-out";
        return user.id === accountId ? "ended" : { other: user.name };
      } catch {
        return "failed";
      }
    };
    // Shows what a confirmed refusal says, and returns false when the files may still open.
    const refused = (confirmed: Confirmed, status: "refused" | "ended") => {
      if (confirmed === "failed" || (typeof confirmed === "object" && "open" in confirmed))
        return false;
      if (confirmed === "signed-out") signedOut.current();
      else if (confirmed === "ended") setView({ status });
      else setView({ status: "other-account", name: confirmed.other });
      return true;
    };
    // Nothing reads the files from here, so a recheck only asks who is signed in.
    const tooLarge = () => {
      setView({ status: "too-large" });
      interrupt.current = () =>
        void whoIsHere().then((found) => {
          if (!signal.aborted && found !== "ended") refused(found, "refused");
        });
    };
    setView({ status: "loading" });
    setFailures(0);
    void (async () => {
      let files: Files;
      try {
        files = await current(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TooManyFilesError) tooLarge();
        else if (error instanceof VersionMismatchError) setView({ status: "version-mismatch" });
        else if (!refusedStatus(error)) setView({ status: "load-failed" });
        else {
          const confirmed = await confirm();
          if (!signal.aborted && !refused(confirmed, "refused")) setView({ status: "load-failed" });
        }
        return;
      }
      if (signal.aborted) return;
      setView({ status: "ready", files });
      let delay = RETRY_INITIAL_MS,
        reload = false,
        // The level or a rule changed, so the files shown carry levels the member no longer has.
        stale = false,
        // After a failure the server answers at once, so the files show they caught up as soon as they do.
        held = true;
      while (!signal.aborted) {
        const step = new AbortController(),
          stepSignal = AbortSignal.any([signal, step.signal]);
        const stop = (again: boolean) => {
          reload ||= again;
          step.abort();
        };
        interrupt.current = stop;
        const reading: boolean = reload;
        reload = false;
        const started = Date.now(),
          previous = files.nextCursor;
        try {
          if (reading) files = await current(stepSignal);
          else {
            const log = await loadLog(
              session,
              files.nextCursor,
              new Map(files.fileAccumulator),
              MAX_LOG_PAGES,
              stepSignal,
              files.epochLogFloor,
              held ? VIEW_LOG_HOLD_MS : undefined,
              files.meta.access !== "edit",
            );
            const meta = await loadMeta(session, stepSignal);
            const next = {
              ...files,
              ...log,
              meta,
              files: filesFromAccumulator(log.fileAccumulator),
            };
            // A rule changed since the files were read, so the log's cursor may skip files that just became visible.
            // A file at a new path has no level yet. Either way the current files say.
            stale ||= meta.reach !== files.meta.reach;
            // A file can be missing halfway through a long catch-up, so the list waits for the end.
            if (log.hasMore && !stale) {
              files = { ...files, ...log };
              continue;
            }
            if (stale || next.files.some((file) => !files.levels.has(file.path))) {
              if (stale) setView({ status: "ready", files, resetting: true });
              reload = true;
              continue;
            }
            files = next;
          }
          setView({ status: "ready", files });
          stale = false;
          setFailures(0);
          delay = RETRY_INITIAL_MS;
          const elapsed = Date.now() - started,
            waited = held;
          held = true;
          if (!reading && waited && files.nextCursor === previous && elapsed < VIEW_LOG_HOLD_MS)
            await waitForRetry(VIEW_LOG_HOLD_MS - elapsed, stepSignal).catch(() => {});
        } catch (error) {
          if (signal.aborted) return;
          // Try again ends a read of the current files only to start another.
          if (step.signal.aborted) {
            reload ||= reading;
            continue;
          }
          if (error instanceof VersionMismatchError) {
            setView({ status: "version-mismatch" });
            return;
          }
          if (error instanceof TooManyFilesError) {
            tooLarge();
            return;
          }
          if (error instanceof EpochFloorChangedError && error.reason === "epoch")
            setView({ status: "ready", files, resetting: true });
          let granted: ViewMeta | undefined;
          if (reading && refusedStatus(error)) {
            const confirmed = await confirm();
            if (signal.aborted || refused(confirmed, "ended")) return;
            if (typeof confirmed === "object" && "open" in confirmed) granted = confirmed.open;
          }
          // Any failed read may hide a level change. The grant says, when it answers.
          if (!stale) {
            granted ??= await loadMeta(session, stepSignal).catch(() => undefined);
            if (signal.aborted) return;
            stale = granted !== undefined && granted.reach !== files.meta.reach;
            if (stale) setView({ status: "ready", files, resetting: true });
          }
          // A new epoch starts again from the current files. So do a refusal and a level change: a rule change
          // refuses a held read as a lost membership does, and only a refused read of the current files ends the membership.
          if (
            !reading &&
            (stale || error instanceof EpochFloorChangedError || refusedStatus(error))
          ) {
            reload = true;
            continue;
          }
          // The current files could not load at the new level.
          if (stale) {
            setView({ status: "load-failed" });
            return;
          }
          reload = reading;
          setFailures((count) => count + 1);
          held = false;
          // Try again ends the wait at once.
          await waitForRetry(delay, stepSignal).catch(() => {});
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        } finally {
          if (interrupt.current === stop) interrupt.current = null;
        }
      }
    })();
    return () => {
      controller.abort();
      interrupt.current = null;
    };
  }, [session, accountId, attempt]);
  return {
    view,
    failures,
    retry: useCallback(() => interrupt.current?.(false), []),
    recheck: useCallback(() => interrupt.current?.(true), []),
  };
}

function WorkspaceOpening() {
  return (
    <div className="state-page workspace-opening" aria-busy="true">
      <span className="bar-mark">
        <DohcMark />
      </span>
      <main className="state">
        <div className="pending-state">
          <span className="pending-ring" aria-hidden="true" />
          <span>Opening the workspace</span>
        </div>
      </main>
    </div>
  );
}

function MemberWorkspace({
  target,
  account,
  signingOut,
  signOutError,
  onSignOut,
  onSessionEnded,
  onUnsent,
  onCollectionDirty,
  toastSlot,
  kept,
  nameFor,
}: {
  target: Exclude<WorkspaceTarget, { kind: "list" }>;
  account: Account;
  signingOut: boolean;
  signOutError: string | null;
  onSignOut(through?: SignOutThrough): void;
  onSessionEnded(): void;
  onUnsent(path: string, text: string, discarded?: boolean): void;
  onCollectionDirty(dirty: boolean): void;
  toastSlot: HTMLElement | null;
  kept: ReactNode;
  // The open page's row is named as the kept rows name theirs, so two of the same name read apart.
  nameFor(path: string): string;
}) {
  const session = viewSession(target);
  // The owner's page reads, posts and edits as a member's does. The owner edits every page.
  const owner = target.kind === "owner",
    grantId = target.kind === "member" ? target.grantId : null;
  const collectionTarget: CollectionTarget = owner
    ? { workspaceId: target.workspaceId }
    : { grantId: grantId! };
  const place = String(
    new URLSearchParams(owner ? { workspaceId: target.workspaceId } : { grantId: grantId ?? "" }),
  );
  const [attempt, setAttempt] = useState(0);
  const { lists, ask, dropQuestion } = useKeptLists()!;
  const {
    view,
    failures,
    retry: retryFiles,
    recheck: recheckFiles,
  } = useMemberFiles(session, account.id, attempt, () => {
    lists.signedOut();
    onSessionEnded();
  });
  // Nobody else learns of this account's changes, and none of them can be sent.
  useLayoutEffect(() => {
    if (view.status !== "other-account") return;
    lists.clear();
    dropQuestion();
  }, [view.status, lists, dropQuestion]);
  // A toast closed while the reads still fail stays closed until the files catch up.
  const [behindDismissed, setBehindDismissed] = useState(false);
  useEffect(() => {
    if (failures === 0) setBehindDismissed(false);
  }, [failures]);
  const [selectedPath, setSelectedPath] = useState((owner && target.file) || "");
  const [selectedCollection, setSelectedCollection] = useState<Collection | null>(null);
  const [tableReset, setTableReset] = useState(0);
  const [leavingCollection, setLeavingCollection] = useState<(() => void) | null>(null);
  const tableDirty = useRef(false);
  const [tab, setTab] = useState<Tab>("page"),
    [side, setSide] = useState<Side>("chats"),
    [unread, setUnread] = useState(0);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [bandSlot, setBandSlot] = useState<HTMLElement | null>(null);
  // The open page's unsent edits, while dohc cannot send them, sit under the kept ones, just above the page.
  const [draftSlot, setDraftSlot] = useState<HTMLElement | null>(null);
  const leave = useRef<((action: () => void) => void) | null>(null),
    tabs = useRef(new Map<Tab, HTMLButtonElement>());
  const narrow = useNarrow();
  const [sideNode, setSideNode] = useState<HTMLDivElement | null>(null);
  useCornerAboveComposer(narrow ? sideNode : null, toastSlot?.parentElement ?? null);
  const files = view.status === "ready" ? view.files : null;
  const previewScope =
    files && view.status === "ready" && !view.resetting
      ? JSON.stringify([session, files.meta.access, files.meta.reach, files.epochLogFloor])
      : null;
  const blobCache = useBlobPreviewCache(previewScope);
  const name = files?.meta.subjectName ?? (owner ? "Unnamed workspace" : "Shared workspace");
  // An ended membership reads nothing more, so its page names the workspace as it was last read.
  const lastName = useRef<string | null>(null);
  if (files?.meta.subjectName) lastName.current = files.meta.subjectName;
  useEffect(() => {
    document.title = files ? `${name} · dohc` : "Shared with dohc";
  }, [files !== null, name]);
  useEffect(() => {
    if (!files) return;
    setSelectedPath((path) =>
      files.files.some((file) => file.path === path)
        ? path
        : (folderFile(files.files, path) ?? files.files[0]?.path ?? ""),
    );
  }, [files]);
  // A link can name a page that has since moved. The page says so, since it opens another file in its place.
  const linked = useRef((owner && target.file) || null),
    [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    const path = linked.current;
    if (!files || !path) return;
    linked.current = null;
    if (!files.files.some((file) => file.path === path) && !folderFile(files.files, path))
      setMissing(path);
  }, [files]);
  const [searching, setSearching] = useState(false);
  const searchable = owner && (view.status === "ready" || view.status === "too-large");
  useSearchShortcut(searchable, () => setSearching(true));
  // Search closes with the workspace, and does not come back by itself.
  useEffect(() => {
    if (!searchable) setSearching(false);
  }, [searchable]);
  const listing = useMemberListing(view.status === "ready" ? place : null, account.id, (reason) =>
      placeGone(reason),
    ),
    { refresh: refreshListing } = listing;
  // The relay answers 404 for one file or Group the member no longer reaches, as for a lost membership.
  // Reading the files and Groups again tells the two apart: only a refused read of the files ends the membership.
  const placeGone = (reason: Ended) => {
    if (reason === "signed-out") return onSessionEnded();
    recheckFiles();
    refreshListing();
  };
  // A file's Comments that went away open again once the files read again still list the file.
  const commentsGone = useRef(false),
    [commentsRead, setCommentsRead] = useState(0);
  useEffect(() => {
    if (!files || !commentsGone.current) return;
    commentsGone.current = false;
    setCommentsRead((count) => count + 1);
  }, [files]);
  // A changed reach can change a Group's level or hide it, so it reads the Groups again at once.
  // The first reach that arrives needs no second read: the Groups' first read starts with it.
  const reach = files?.meta.reach,
    readReach = useRef(reach);
  useEffect(() => {
    const before = readReach.current;
    readReach.current = reach;
    if (before !== undefined && reach !== undefined && before !== reach) refreshListing();
  }, [reach, refreshListing]);
  // Groups and Comments share one read, so one toast reports it. Each failure raises it again.
  const [listingDismissed, setListingDismissed] = useState(false);
  useEffect(() => {
    if (listing.found === "failed") setListingDismissed(false);
  }, [listing.found]);
  const guardLeave = (action: () => void, asked = false) => {
    if (!asked && selectedCollection && tableDirty.current) {
      setLeavingCollection(() => action);
      return;
    }
    (leave.current ?? ((run) => run()))(action);
  };
  // Another page doesn't keep the list changes this one holds, so it asks in one question with any typing.
  const leaveTo = async (path: string) => {
    const go = () => {
      lists.allowLeaving();
      navigate.to(path);
    };
    if (!lists.count) return guardLeave(go);
    // Another account isn't told what this one kept. With no answer, the page already says there's something.
    if (!(await lists.ready()) && (lists.away || !lists.unanswered)) return;
    if (!lists.count) return guardLeave(go);
    if (!(await ask(leaveWords(lists.count, tableDirty.current)))) return;
    tableDirty.current = false;
    onCollectionDirty(false);
    setTableReset((n) => n + 1);
    guardLeave(go, true);
  };
  const signOut = () => onSignOut(guardLeave);
  // A file whose text is gone has changed. The follow brings its new text; this says whether to wait for it.
  const refreshStale = useCallback(
    async (path: string, blobSha256: string) => {
      try {
        const file = filesFromAccumulator((await loadCurrentState(session)).fileAccumulator).find(
          (item) => item.path === path,
        );
        return file === undefined || file.blobSha256 !== blobSha256;
      } catch {
        return false;
      }
    },
    [session],
  );
  // A level the owner or an admin changes while the page is open says so in a toast. The page has no Notices list to keep it.
  const access = files?.meta.access,
    changedBy = useRef(files?.meta.levelChangedBy);
  changedBy.current = files?.meta.levelChangedBy;
  const shownAccess = useRef(access);
  const [levelNote, setLevelNote] = useState<{ words: string; lower: boolean } | null>(null);
  useEffect(() => {
    const before = shownAccess.current;
    shownAccess.current = access;
    if (!access || !before || before === access) return;
    setLevelNote({
      words: levelChangedWords(access, changedBy.current),
      lower: LEVEL_RANK[access] < LEVEL_RANK[before],
    });
  }, [access]);

  const searchDialog = (onOpen: (path: string) => void, opensFiles: boolean) =>
    owner &&
    searching && (
      <HomeSearch
        accountId={account.id}
        workspaceId={target.workspaceId}
        opensFiles={opensFiles}
        onOpen={onOpen}
        onClose={() => setSearching(false)}
        onSignedOut={onSessionEnded}
        onRefused={recheckFiles}
      />
    );

  // An owner's workspace does not end as a membership does. Its refusal says which account owns it.
  if (view.status === "ended" && !owner)
    return (
      <StatePage
        icon="unlink"
        title={
          lastName.current
            ? `Your membership in ${lastName.current} ended.`
            : "Your membership ended."
        }
      >
        <p>Ask the owner to invite you again to keep working in it.</p>
        {/* The one step a browser can take here: another account the owner invited. */}
        <p className="join-aside">
          Signed in as <span className="join-name">{account.name}</span> ·{" "}
          <button
            className="join-link"
            type="button"
            disabled={signingOut}
            onClick={() => onSignOut()}
          >
            Sign out
          </button>
        </p>
        {signOutError && <LaunchFailure role="alert" message={signOutError} />}
        {kept}
      </StatePage>
    );
  if (view.status === "other-account")
    return (
      <StatePage icon="users" title={`This browser is now signed in as ${view.name}.`}>
        <p>
          Sign in as {account.name} to keep working in {lastName.current ?? "this workspace"}.
        </p>
        <button
          className="handoff-button secondary"
          type="button"
          disabled={signingOut}
          onClick={() => onSignOut()}
        >
          {signingOut ? "Signing out…" : "Switch account"}
        </button>
        {/* The browser now names another account, so it shows none of this one's kept edits. */}
        {signOutError && <LaunchFailure role="alert" message={SWITCH_FAILED} />}
      </StatePage>
    );
  if (view.status === "too-large")
    return (
      <StatePage icon="info" title="This workspace is too large to open in a browser.">
        <p>Open it in the dohc desktop app.</p>
        {owner && (
          <button
            className="handoff-button secondary"
            type="button"
            onClick={() => setSearching(true)}
          >
            Search pages
          </button>
        )}
        {searchDialog(() => {}, false)}
        {kept}
      </StatePage>
    );
  if (view.status === "refused" || view.status === "ended")
    return (
      <StatePage icon="unlink" title="dohc could not open this workspace with this account.">
        <p>
          This browser is signed in as {account.name}.{" "}
          {owner
            ? "Switch to the account that owns this workspace."
            : "Ask the owner to invite this account, or switch to another."}
        </p>
        <button
          className="handoff-button secondary"
          type="button"
          disabled={signingOut}
          onClick={() => onSignOut()}
        >
          {signingOut ? "Signing out…" : "Switch account"}
        </button>
        {signOutError && <LaunchFailure role="alert" message={SWITCH_FAILED} />}
        {kept}
      </StatePage>
    );
  if (view.status === "load-failed")
    return (
      <StatePage icon="alert" failed title="dohc could not open this workspace.">
        <p>Check your connection, then choose Try again.</p>
        <button
          className="handoff-button secondary"
          type="button"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Try again
        </button>
        {kept}
      </StatePage>
    );
  if (view.status === "version-mismatch")
    return (
      <StatePage icon="refresh" title="This page does not match its server.">
        <p>Reload it to get the version the server expects.</p>
        <button
          className="handoff-button secondary"
          type="button"
          onClick={() => location.reload()}
        >
          Reload
        </button>
        {kept}
      </StatePage>
    );
  if (!files) return <WorkspaceOpening />;

  const selected = files.files.find((file) => file.path === selectedPath) ?? files.files[0];
  const tree = fileTree(files.files);
  const segments = selected?.path.split("/") ?? [];
  // The open file's own level. A file whose level hasn't arrived offers nothing the relay might refuse.
  const level = selected ? (files.levels.get(selected.path) ?? "view") : files.meta.access;
  const live =
    (owner || level === "edit") &&
    selected !== undefined &&
    selected.contentKind === "text" &&
    isMarkdown(selected.path);
  const choose = (path: string) => {
    const go = () => {
      setSelectedCollection(null);
      setSelectedPath(path);
      if (narrow) setTab("page");
    };
    if (!selectedCollection && path === selected?.path) go();
    else guardLeave(go);
  };
  const openCollection = (collection: Collection) => {
    const go = () => {
      setSelectedCollection(collection);
      if (narrow) setTab("page");
    };
    if (selectedCollection?.datasetId === collection.datasetId) go();
    else guardLeave(go);
  };
  const readView = selected ? (
    <FileView
      scope={previewScope && JSON.stringify([previewScope, level])}
      session={session}
      file={selected}
      files={files.files}
      cache={blobCache}
      onSelect={choose}
      onStaleBlob={refreshStale}
    />
  ) : null;
  const shownTab = narrow ? tab : null;
  const panel = (id: Tab) =>
    narrow
      ? {
          role: "tabpanel",
          "aria-labelledby": `workspace-tab-${id}`,
          inert: tab !== id,
          "data-shown": tab === id,
        }
      : {};
  // What shows beside the page: on a phone, the tab when it is Comments or Chats.
  const showing: Side | null = narrow ? (tab === "comments" || tab === "chats" ? tab : null) : side;
  const sidePanel = (id: Side) => ({
    role: "tabpanel",
    "aria-labelledby": narrow ? `workspace-tab-${id}` : `side-tab-${id}`,
    inert: showing !== id,
    "data-shown": showing === id,
  });
  const moveTab =
    <T extends Tab>(list: { id: T }[], current: T, choose: (id: T) => void) =>
    (event: KeyboardEvent<HTMLDivElement>) => {
      const index = list.findIndex((item) => item.id === current);
      const next =
        event.key === "ArrowRight"
          ? (index + 1) % list.length
          : event.key === "ArrowLeft"
            ? (index + list.length - 1) % list.length
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? list.length - 1
                : -1;
      if (next < 0) return;
      event.preventDefault();
      choose(list[next]!.id);
      tabs.current.get(list[next]!.id)?.focus();
    };
  const tabLabel = (item: { id: Tab; label: string }) => (
    <>
      {item.label}
      {item.id === "chats" && unread > 0 && (
        <span className="unread-count">
          {unread}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </>
  );

  return (
    <div className="viewer link-page workspace-page" data-tab={shownTab ?? undefined}>
      <nav id="workspace-files" aria-label="Workspace files" {...panel("files")}>
        <div className="workspace-title">
          <span className="bar-mark">
            <DohcMark />
          </span>
          <h1 className="workspace-name">{name}</h1>
          {owner && (
            <button
              className="icon-button workspace-search"
              type="button"
              aria-label="Search"
              aria-keyshortcuts="Control+K Meta+K"
              title="Search pages (Ctrl+K)"
              onClick={() => setSearching(true)}
            >
              <Icon name="search" />
            </button>
          )}
          {owner && (
            <a
              className="icon-button workspace-canvas"
              href={ownerCanvasPath(target.workspaceId)}
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  void leaveTo(ownerCanvasPath(target.workspaceId));
                }
              }}
            >
              Canvas
            </a>
          )}
          <a
            className="icon-button workspace-all"
            href={WORKSPACES_PATH}
            aria-label="All workspaces"
            title="All workspaces"
            onClick={(event) => {
              if (
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey
              ) {
                event.preventDefault();
                void leaveTo(WORKSPACES_PATH);
              }
            }}
          >
            <Icon name="grid" size={16} />
          </a>
        </div>
        {files.files.length ? (
          <FileTree
            tree={tree}
            label="Workspace files"
            selected={selectedCollection ? "" : (selected?.path ?? "")}
            onSelect={(file) => choose(file.path)}
          />
        ) : (
          <p className="workspace-empty">No files in this workspace yet.</p>
        )}
        <CollectionList
          target={collectionTarget}
          selected={selectedCollection?.datasetId ?? null}
          disabled={signingOut}
          onRefused={owner ? lists.refused : undefined}
          onOpen={openCollection}
        />
        <div className="workspace-account">
          <span title={account.name}>{account.name}</span>
          <button
            className="handoff-button secondary"
            type="button"
            disabled={signingOut}
            onClick={signOut}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
          {signOutError && <p role="alert">{signOutError}</p>}
        </div>
      </nav>
      <div className="page" id="workspace-main" {...panel("page")}>
        <header>
          <div className="bar-left">
            <span className="bar-mark narrow-mark">
              <DohcMark />
            </span>
            {selectedCollection ? (
              <div className="crumbs">
                <b>{selectedCollection.name}</b>
              </div>
            ) : (
              selected && (
                <div className="crumbs">
                  {segments.slice(0, -1).map((folder, index) => (
                    <span key={index}>{folder}</span>
                  ))}
                  <b>{segments.at(-1)}</b>
                </div>
              )
            )}
          </div>
          <div className="header-actions">
            <div className="workspace-status" ref={setStatusSlot} />
            {failures > 0 && (
              <span className="workspace-dated" title={DATED_TITLE}>
                <Icon name="clock" size={12} />
                {DATED}
              </span>
            )}
            {!selectedCollection && <span className="badge">{owner ? "Owner" : BADGE[level]}</span>}
          </div>
        </header>
        <div className="page-band" ref={setBandSlot} />
        {kept}
        <div className="workspace-kept" ref={setDraftSlot} />
        <div className="layout">
          <div className="scroller">
            <div className="column">
              {selectedCollection ? (
                <CollectionTable
                  key={`${selectedCollection.datasetId}:${tableReset}`}
                  target={collectionTarget}
                  collection={selectedCollection}
                  onRefused={owner ? lists.refused : undefined}
                  onDirty={(dirty) => {
                    tableDirty.current = dirty;
                    onCollectionDirty(dirty);
                  }}
                />
              ) : selected ? (
                <>
                  <h1 className="page-title">{fileTitle(selected.path)}</h1>
                  <main className="content">
                    {live ? (
                      <Suspense fallback={readView}>
                        <MemberLivePage
                          key={selected.path}
                          target={
                            owner ? { workspaceId: target.workspaceId } : { grantId: grantId! }
                          }
                          accountId={account.id}
                          path={selected.path}
                          draftName={nameFor(selected.path)}
                          readView={readView}
                          statusSlot={statusSlot}
                          bandSlot={bandSlot}
                          draftSlot={draftSlot}
                          toastSlot={toastSlot}
                          leave={leave}
                          onUnsent={(text, discarded) => onUnsent(selected.path, text, discarded)}
                        />
                      </Suspense>
                    ) : (
                      readView
                    )}
                  </main>
                </>
              ) : (
                <div className="empty-state">
                  <p>
                    No files in this workspace yet. This page shows them as soon as they arrive.
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      <div
        className="side-panel workspace-side"
        ref={setSideNode}
        {...(narrow ? { inert: showing === null, "data-shown": showing !== null } : {})}
      >
        {!narrow && (
          <div
            className="side-tabs"
            role="tablist"
            aria-label="Beside the page"
            onKeyDown={moveTab(SIDES, side, setSide)}
          >
            {SIDES.map((item) => (
              <button
                key={item.id}
                ref={(node) => {
                  if (node) tabs.current.set(item.id, node);
                }}
                id={`side-tab-${item.id}`}
                role="tab"
                type="button"
                aria-selected={side === item.id}
                aria-controls={item.panel}
                tabIndex={side === item.id ? 0 : -1}
                onClick={() => setSide(item.id)}
              >
                {tabLabel(item)}
              </button>
            ))}
          </div>
        )}
        <div className="side-stack">
          <div id="workspace-comments" {...sidePanel("comments")}>
            {showing === "comments" &&
              (selectedCollection ? (
                <p className="chat-state">Choose a file to read or add comments.</p>
              ) : selected ? (
                <MemberComments
                  key={commentsRead}
                  found={listing.found}
                  onRetry={listing.retry}
                  path={selected.path}
                  objectId={selected.objectId ?? ""}
                  access={level === "view" ? "read-only" : "read-write"}
                  onEnded={(reason) => {
                    commentsGone.current = true;
                    placeGone(reason);
                  }}
                />
              ) : (
                <p className="chat-state">No files in this workspace yet.</p>
              ))}
          </div>
          <div className="workspace-chats" id="workspace-chats" {...sidePanel("chats")}>
            <MemberChats
              found={listing.found}
              reads={listing.reads}
              onRetry={listing.retry}
              onMoved={listing.catchUp}
              since={files.nextCursor}
              shown={showing === "chats"}
              onEnded={placeGone}
              onUnread={setUnread}
              memberLevel={files.meta.access}
            />
          </div>
        </div>
      </div>
      {narrow && (
        <div
          className="workspace-tabs"
          role="tablist"
          aria-label="Workspace"
          onKeyDown={moveTab(TABS, tab, setTab)}
        >
          {TABS.map((item) => (
            <button
              key={item.id}
              ref={(node) => {
                if (node) tabs.current.set(item.id, node);
              }}
              id={`workspace-tab-${item.id}`}
              role="tab"
              type="button"
              aria-selected={tab === item.id}
              aria-controls={item.panel}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => setTab(item.id)}
            >
              {tabLabel(item)}
            </button>
          ))}
        </div>
      )}
      {listing.found === "failed" &&
        !listingDismissed &&
        toastSlot &&
        createPortal(
          <Toast
            title={LISTING_FAILED}
            body={CHECK_CONNECTION}
            onRetry={listing.retry}
            onDismiss={() => setListingDismissed(true)}
          />,
          toastSlot,
        )}
      {failures >= BEHIND_REPORT_FAILURES &&
        !behindDismissed &&
        toastSlot &&
        createPortal(
          <Toast
            title={FILES_BEHIND}
            body={CHECK_CONNECTION}
            onRetry={retryFiles}
            onDismiss={() => setBehindDismissed(true)}
          />,
          toastSlot,
        )}
      {searchDialog((path) => {
        // A page that arrived since this list was read opens by its address, which reads the list again.
        if (files.files.some((file) => file.path === path)) choose(path);
        else if (owner) void leaveTo(ownerFilePath(target.workspaceId, path));
      }, true)}
      {missing &&
        toastSlot &&
        createPortal(
          <Toast
            title={`dohc could not find ${fileTitle(missing)}.`}
            body="It may have been moved or deleted."
            tone="warning"
            onDismiss={() => setMissing(null)}
          />,
          toastSlot,
        )}
      {levelNote &&
        toastSlot &&
        createPortal(
          <Toast
            title={levelNote.words}
            tone={levelNote.lower ? "warning" : "success"}
            onDismiss={() => setLevelNote(null)}
          />,
          toastSlot,
        )}
      {leavingCollection && (
        <Suspense fallback={null}>
          <DiscardDraft
            cancel={() => setLeavingCollection(null)}
            confirm={() => {
              const action = leavingCollection;
              tableDirty.current = false;
              onCollectionDirty(false);
              setTableReset((n) => n + 1);
              setLeavingCollection(null);
              action();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
