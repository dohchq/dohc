import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import { accountWords } from "@dohc/interface-words/account";
import { signInUserAgent } from "@dohc/interface-words/devices";
import { fetch } from "expo/fetch";
import { StatusBar } from "expo-status-bar";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState, Platform, View } from "react-native";
import {
  appTeardown,
  createAppRunner,
  createWorkspaceApps,
  type AppRunner,
  type WorkspaceApps,
} from "../apps/appStore";
import {
  createWorkspaceCollections,
  type WorkspaceCollections,
} from "../collections/collectionStore";
import { createAgentStates, type AgentStates } from "../agents/agentState";
import { createChatWakes, type ChatWakes } from "../conversation/chatWakeState";
import { createDraftStore, type DraftStore } from "../conversation/drafts";
import { createAnswerDrafts, type AnswerDrafts } from "../notices/answerDrafts";
import { createUnsentCaptures, type UnsentCaptures } from "../home/unsentCapture";
import { DamagedKept } from "../conversation/DamagedKept";
import { useOutboxState } from "../conversation/useOutbox";
import { createPageDrafts, type PageDrafts } from "../pages/pageDrafts";
import { SharedText } from "../../modules/capture-shortcut";
import { sharedFolder } from "../../modules/shared-folder";
import { createSharedText, type SharedTextStore } from "../home/sharedText";
import { createScopedEnds, type ScopedEnds } from "../pages/pageLive";
import { createAccount, type Account, type AccountState, type SignIn } from "../server/account";
import { clearBinaryCacheOnSignInChange, clearBinaryFileCache } from "../server/binaryFiles";
import { createCacheRows, type CacheRows } from "../server/cacheRows";
import { createCaptureQueue, type CaptureQueue } from "../server/captureQueue";
import { createCacheDatabase, createKeptDatabase, keptHasRoom } from "../server/keptDatabase";
import { createKeptShares, type KeptShares } from "../server/keptShares";
import { pictureFiles } from "../server/pictureFiles";
import { openNow } from "../server/keptStore";
import {
  clearNoticeListsOnSignInChange,
  createNoticeStore,
  type NoticeStore,
} from "../server/noticeStore";
import { createOpenQuestions, type OpenQuestionStore } from "../server/openQuestions";
import { createOpenWorkspace, type OpenWorkspaceState } from "../server/openWorkspace";
import { createOutbox, type Outbox, type OutboxState } from "../server/outbox";
import { pendingSignOuts, readGeneration } from "../server/pushRegistration";
import { createAlerts, type Alerts } from "../push/alerts";
import { clearAlertsAtSignOut, nativeAlerts, pushDevices } from "../push/nativeAlerts";
import { useAlertReplies } from "../push/nativeReplies";
import { createTappedReplies, type TappedReplies } from "../push/tappedReplies";
import { cacheScope, createReadCache, views, type WorkspaceData } from "../server/workspaceData";
import { pageTimings } from "../pages/pageTimings";
import {
  createWorkspaceList,
  type WorkspaceList,
  type WorkspaceListStore,
} from "../server/workspaceList";
import { createKeptChanges, type KeptChanges } from "../collections/keptChanges";
import { createSketchDrafts, type SketchDrafts } from "../sketches/sketchDrafts";
import { afterLaunch, launchTimings } from "../startup";
import { useTheme } from "../theme";
import { keepFields } from "./accountValues";
import { Button } from "./Button";
import { Connect } from "./Connect";
import { ProblemLine } from "./ProblemLine";
import { secureSignInStore } from "./secureSignInStore";

/**
 * The account's stores and actions. Each keeps its identity until the sign-in or the open workspace changes, so a
 * screen that reads only these does not render again when the account's state, its workspace list, or a Sign out's
 * delete changes.
 */
export interface AccountStores {
  readonly account: Account;
  /** The current sign-in, or null when signed out or still loading. */
  readonly signIn: SignIn | null;
  /** Chat writes waiting for the server. Only the composer adds to it. */
  readonly outbox: Outbox;
  readonly captureQueue: CaptureQueue;
  /** What other apps shared into dohc, waiting to be added. In memory only. */
  readonly sharedText: SharedTextStore;
  /** The same store on an iPhone with the share extension, which keeps them, or null. */
  readonly keptShares: KeptShares | null;
  readonly data: WorkspaceData | null;
  /** The account's Notices, whichever workspace is open. */
  readonly notices: NoticeStore | null;
  /** The open questions the account's agents asked, in memory only. It reads while a screen wants it. */
  readonly questions: OpenQuestionStore | null;
  /** The wakes of the conversations on screen, one sign-in's and open workspace's, in memory only. */
  readonly wakes: ChatWakes | null;
  /** What the open workspace's chats say of their agents, in memory only. It reads while a screen wants it. */
  readonly agents: AgentStates | null;
  /** The app running on the phone, in memory only. */
  readonly runner: AppRunner;
  /** The open workspace's published apps. */
  readonly apps: WorkspaceApps | null;
  /** The open workspace's transactional Collections. */
  readonly collections: WorkspaceCollections | null;
  /** Pages edited live, which end with their sign-in and workspace, as a running app does. */
  readonly livePages: ScopedEnds;
  /** The sign-in's alerts on this phone, or null. */
  readonly alerts: Alerts | null;
  readonly workspaceList: WorkspaceListStore | null;
  readonly cacheRows: CacheRows;
  /** The composers' unsent text, in kept.db; Sign out deletes it. */
  readonly drafts: DraftStore;
  readonly answerDrafts: AnswerDrafts | null;
  /** The unsent replies whose alerts were tapped, until their words are in those drafts. */
  readonly tappedReplies: TappedReplies;
  /** Capture forms a session's end took down, in memory; Sign out clears them. */
  readonly unsentCaptures: UnsentCaptures;
  /** Each sketch's unsaved changes, in kept.db; Sign out deletes them. */
  readonly sketchDrafts: SketchDrafts;
  /** Each page's edits the server hasn't confirmed, in kept.db; Sign out deletes them. */
  readonly pageDrafts: PageDrafts;
  /** Edits and new records of Collections that haven't saved, in kept.db; Sign out deletes them. */
  readonly keptChanges: KeptChanges;
  readonly chooseWorkspace: (workspaceId: string) => void;
  readonly preloadWorkspace: (workspaceId: string) => void;
  readonly reloadWorkspaces: () => void;
  readonly setShowOnPhone: (workspaceId: string, showOnPhone: boolean) => void;
}

/** The account's state, which changes as it signs in, reads its workspace list, and opens a workspace. */
export interface AccountStatus {
  readonly state: AccountState;
  /** Whether a Sign out's delete of the outbox failed. */
  readonly deletion: OutboxState["deletion"];
  readonly workspaces: WorkspaceList;
  /** The workspace open on the phone: the one chosen, or the first that shows. Null when none shows. */
  readonly currentWorkspaceId: string | null;
  /** The workspace chosen last is still being read from this phone, so none is open yet. */
  readonly choosingWorkspace: boolean;
}

type AccountValue = AccountStores & AccountStatus;

const StoresContext = createContext<AccountStores | null>(null);
const StatusContext = createContext<AccountStatus | null>(null);

const LOADING: WorkspaceList = { status: "loading" };
const noList = { subscribe: () => () => undefined, state: () => LOADING };
const NONE: OpenWorkspaceState = { currentWorkspaceId: null, data: null, choosing: false };
const noOpen = { subscribe: () => () => undefined, state: () => NONE };

// A build without sample data: the phone's sign-in, the account's workspaces, and what the phone has read of the open
// one, for every screen. Requests go through expo/fetch, which honours the client's `credentials: "omit"` and
// `redirect: "error"` whatever the global fetch is.
//
// The open workspace's reads live in one store, made for its sign-in and workspace (src/server/openWorkspace.ts).
// Switching workspace, signing out and a new sign-in each make another and stop the last, so nothing the last one
// started can reach the screen. Its feed runs while the app is in the foreground. The read cache keeps a copy in
// cache.db, saved before the app goes to the background, so a relaunch shows what was read last. Whenever the sign-in
// changes or ends, it empties and deletes cache.db and the kept pictures; at Sign out, that comes after kept.db's commit.
//
// The account's Notices live in their own store, beside the list, so they outlive the open workspace
// (src/server/noticeStore.ts). It reads while the app is in the foreground, and reads the whole list again on each
// return, when the account's workspace list is read again too. Its list and marks are in kept.db. The list goes
// whenever the sign-in changes or ends; the marks wait for their account, and go at Sign out.
//
// The outbox (src/server/outbox.ts) is the account's too, beside the cache and outside any workspace's store. It sends
// only with its records' own account, keeps them through a 401, and deletes them, with the account's Notice rows, at
// Sign out. A read that shows a saved write's result hands it off. A return to the front tries again whatever failed,
// and asks again at once. Only where its Sign out delete stands reaches the screen, so the rest of its changes render
// nothing.
//
// A running app and the apps read (src/apps/appStore.ts), a page edited live (src/pages/pageLive.ts) and the Collections
// read (src/collections/collectionStore.ts) end before anything else happens at Sign out, a sign-in change (a 401
// included), a workspace switch, Show on phone off and a 404 for the workspace.
export function AccountProvider({ children }: { children: ReactNode }) {
  const [runner] = useState(createAppRunner);
  const [livePages] = useState(createScopedEnds);
  const [stores] = useState(createScopedEnds);
  const [teardown] = useState(() => appTeardown(runner, livePages, stores));
  // Sign out deletes the account's kept.db rows: the sign-in ends, and its token goes, once that delete has committed.
  // Both files open once per install.
  const keptSharesRef = useRef<KeptShares | null>(null);
  const [kept] = useState(() => createKeptDatabase(() => keptSharesRef.current?.foundDamaged()));
  const [cacheFile] = useState(createCacheDatabase);
  const [cacheRows] = useState(() => createCacheRows(cacheFile));
  const [cache] = useState(() => createReadCache(cacheRows, pictureFiles));
  const [outbox] = useState(() =>
    createOutbox({
      store: kept,
      // The extension keeps nothing more for an account while its rows go.
      deleting: {
        before: async () => keptSharesRef.current?.withdraw(),
        after: async () => keptSharesRef.current?.purge(),
      },
    }),
  );
  const [drafts] = useState(() => createDraftStore({ store: kept, held: outbox.holding }));
  const [tappedReplies] = useState(() =>
    createTappedReplies({ outbox, drafts, generation: (of) => readGeneration(kept, of) }),
  );
  const [unsentCaptures] = useState(createUnsentCaptures);
  const [sketchDrafts] = useState(() =>
    createSketchDrafts({ store: kept, held: outbox.holding, hasRoom: keptHasRoom }),
  );
  const [pageDrafts] = useState(() => createPageDrafts({ store: kept, held: outbox.holding }));
  const [keptChanges] = useState(() => createKeptChanges({ store: kept, held: outbox.holding }));
  const openRef = useRef<ReturnType<typeof createOpenWorkspace> | null>(null);
  const [captureQueue] = useState(() =>
    createCaptureQueue({
      store: kept,
      digest: (text) => digestStringAsync(CryptoDigestAlgorithm.SHA256, text),
      held: outbox.holding,
      onSaved: (workspaceId, canvas) => {
        const active = openRef.current?.state().data;
        if (active && active.workspaceId === workspaceId && active.isOpen()) {
          active.invalidate(views.files);
          active.invalidate(views.documentCollections);
          if (canvas) active.invalidate(views.canvas(canvas.id, canvas.objectId));
        }
      },
    }),
  );
  const [keptShares] = useState(() =>
    sharedFolder
      ? createKeptShares({
          store: kept,
          folder: sharedFolder,
          held: outbox.holding,
          claimed: (id) => captureQueue.state().items.some((item) => item.share === id),
        })
      : null,
  );
  keptSharesRef.current = keptShares;
  const [sharedText] = useState<SharedTextStore>(() => keptShares ?? createSharedText(SharedText));
  const [account] = useState(() =>
    createAccount({
      store: secureSignInStore,
      fetch,
      userAgent: signInUserAgent(
        "dohc-phone",
        Platform.OS === "android"
          ? "Android"
          : Platform.OS === "ios" && Platform.isPad
            ? "iPad"
            : "iPhone",
      ),
      onSignOut: teardown.signOut(async (leave, ending) => {
        clearBinaryFileCache();
        await captureQueue.holdForSignOut();
        try {
          await outbox.signOut(async (deleted) => {
            drafts.clear();
            unsentCaptures.clear(deleted);
            keptChanges.forget(deleted);
            await leave();
          }, ending);
        } finally {
          clearBinaryFileCache();
          captureQueue.releaseSignOut();
          keptShares?.refresh();
        }
      }),
      pendingSignOuts: pendingSignOuts(kept),
      onSaved: (saved) => cache.preload(saved),
      currentOwnerHome: () => openRef.current?.state().data?.workspaceId ?? null,
    }),
  );
  const state = useSyncExternalStore(account.subscribe, account.state);
  useEffect(() => {
    void openNow([kept, cacheFile]).then((opened) => opened && launchTimings?.mark("databases"));
    void account.restore();
  }, [account, kept, cacheFile]);
  // Subscribed before the cache and the outbox follow the account, so it runs before either clears anything.
  useEffect(() => teardown.follow(account), [account, teardown]);
  const signIn = state.status === "signed-in" ? state.signIn : null;
  const answerDrafts = useMemo(
    () => signIn && createAnswerDrafts({ store: kept, signIn, held: outbox.holding }),
    [kept, signIn, outbox],
  );

  useEffect(() => cache.follow(account), [account, cache]);
  useEffect(() => clearBinaryCacheOnSignInChange(account), [account]);
  // One that can't be read yet is tried again by the store.
  useEffect(() => void (signIn && drafts.load(signIn).catch(() => undefined)), [signIn, drafts]);
  useEffect(() => pageTimings?.follow(account), [account]);

  useEffect(() => outbox.follow(account), [account, outbox]);
  useEffect(() => captureQueue.follow(account), [account, captureQueue]);
  useEffect(() => sharedText.follow(account), [account, sharedText]);
  const deletion = useSyncExternalStore(outbox.subscribe, () => outbox.state().deletion);
  useEffect(() => {
    // Only a return to the front tries again: going to the background asks for nothing iOS would end anyway.
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") return void drafts.save();
      void account.restoreInFront();
      outbox.wake();
      captureQueue.wake();
      keptShares?.refresh();
    });
    return () => subscription.remove();
  }, [account, outbox, captureQueue, drafts, keptShares]);

  // The saved list shows until the server's answers, so a relaunch opens the last workspace from the cache.
  const list = useMemo<WorkspaceListStore | null>(
    () => signIn && createWorkspaceList(signIn, cache.savedList(signIn)),
    [signIn, cache],
  );
  const workspaces = useSyncExternalStore((list ?? noList).subscribe, (list ?? noList).state);
  useEffect(() => {
    if (workspaces.status !== "ready") return;
    const shown = workspaces.workspaces.filter((w) => w.showOnPhone && w.canOpen);
    captureQueue.workspaces(
      shown.map((w) => w.workspaceId),
      shown.filter((w) => w.photoCaptureAvailable).map((w) => w.workspaceId),
    );
  }, [captureQueue, workspaces]);
  useEffect(() => list?.reload(), [list]);
  const open = useMemo(
    () =>
      signIn && list
        ? createOpenWorkspace({
            signIn,
            list,
            cache,
            onMessages: (workspaceId, messages) => outbox.handoff(signIn, workspaceId, messages),
            onThreads: (workspaceId, threadIds) =>
              outbox.handoffThreads(signIn, workspaceId, threadIds),
            // A workspace that stops being the open one, here or from another device, ends its apps and live pages
            // before its store stops.
            beforeSwitch: teardown.open,
            onGone: teardown.hide,
            probes: true,
          })
        : null,
    [signIn, list, cache, outbox, teardown],
  );
  const { currentWorkspaceId, data, choosing } = useSyncExternalStore(
    (open ?? noOpen).subscribe,
    (open ?? noOpen).state,
  );
  openRef.current = open;
  if (currentWorkspaceId && !choosing) launchTimings?.mark("chosen");
  const apps = useMemo(
    () =>
      signIn && data
        ? createWorkspaceApps({
            signIn,
            workspaceId: data.workspaceId,
            runner,
            fetch,
            cache,
            ends: stores,
            open: data.isOpen,
          })
        : null,
    [signIn, data, runner, cache, stores],
  );
  useEffect(() => () => apps?.stop(), [apps]);
  const collections = useMemo(
    () =>
      signIn && data
        ? createWorkspaceCollections(signIn, data.workspaceId, stores, data.isOpen, keptChanges)
        : null,
    [signIn, data, stores, keptChanges],
  );
  useEffect(() => () => collections?.stop(), [collections]);
  useEffect(() => clearNoticeListsOnSignInChange(account, kept), [account, kept]);
  // As the open workspace's store: making one starts nothing, and the effect runs it.
  const notices = useMemo(
    () =>
      signIn && list
        ? createNoticeStore({ signIn, list, store: kept, held: outbox.holding })
        : null,
    [signIn, list, kept, outbox],
  );
  useEffect(() => {
    if (!open || !list || !notices) return;
    // In the background, iOS would end a held request anyway. A launch can report "unknown" before "active".
    let away = AppState.currentState === "background";
    if (!away) {
      open.resume();
      notices.resume();
    }
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "background") {
        open.resume();
        // A return from the background reads the workspace list again, for a change made on another device.
        if (away) list.reload();
        away = false;
        return notices.resume();
      }
      away = true;
      open.pause();
      notices.pause();
      cache.flush();
    });
    return () => {
      subscription.remove();
      open.stop();
      notices.stop();
    };
  }, [open, list, notices, cache]);

  // Wakes, one sign-in's and open workspace's store's: a sign-in change or a workspace switch stops every read and wait
  // the last one started, before any screen or Notice row wants its conversations again. A Notice row reads its own
  // workspace's wakes through it. Nothing reads in the background.
  const instance = data?.instance ?? null;
  const wakes = useMemo(
    () => (signIn && instance !== null ? createChatWakes({ signIn }) : null),
    [signIn, instance],
  );
  useEffect(() => {
    if (!wakes) return;
    if (AppState.currentState === "background") wakes.pause();
    const subscription = AppState.addEventListener("change", (next) =>
      next === "background" ? wakes.pause() : wakes.resume(),
    );
    return () => {
      subscription.remove();
      wakes.stop();
    };
  }, [wakes]);

  const questions = useMemo(() => (signIn ? createOpenQuestions({ signIn }) : null), [signIn]);
  useEffect(() => {
    if (!questions) return;
    if (AppState.currentState === "background") questions.pause();
    const subscription = AppState.addEventListener("change", (next) =>
      next === "background" ? questions.pause() : questions.resume(),
    );
    // A Notice that arrives, or goes, can come with a question asked or answered. One only marked read can't.
    const ids = () => JSON.stringify(notices?.state().notices.map((notice) => notice.noticeId));
    let listed = ids();
    const unfollow = notices?.subscribe(() => {
      const now = ids();
      if (now === listed) return;
      listed = now;
      questions.reread();
    });
    return () => {
      subscription.remove();
      unfollow?.();
      questions.stop();
    };
  }, [questions, notices]);
  const agents = useMemo(
    () =>
      signIn && data && wakes && questions && notices
        ? createAgentStates({
            workspaceId: data.workspaceId,
            scope: { origin: signIn.origin, accountId: signIn.userId },
            wakes,
            questions,
            notices,
            outbox,
          })
        : null,
    [signIn, data, wakes, questions, notices, outbox],
  );
  useEffect(() => agents?.start(), [agents]);
  useEffect(() => {
    if (!agents) return;
    // At once, not once the screens have heard: Android can hold their renders until the app is back.
    const subscription = AppState.addEventListener("change", (next) =>
      next === "active" ? agents.resume() : agents.pause(),
    );
    return () => subscription.remove();
  }, [agents]);
  // The list covers only the workspaces that show, so a change to them reads it again.
  const showing =
    workspaces.status === "ready"
      ? JSON.stringify(
          workspaces.workspaces.filter((w) => w.showOnPhone && w.canOpen).map((w) => w.workspaceId),
        )
      : null;
  useEffect(() => void questions?.reread(), [questions, showing]);

  const alerts = useMemo(
    () =>
      signIn
        ? createAlerts({
            signIn,
            store: kept,
            native: nativeAlerts,
            devices: pushDevices,
            onWorkspaceMissing: () => list?.reload(),
          })
        : null,
    [signIn, kept, list],
  );
  useEffect(() => {
    if (!alerts) return;
    // Alerts wait for the first canvas screen. Only a return from the background syncs again, not
    // one from Control Center, a notification, Face ID or a system sheet, which pass through "inactive" only.
    const cancel = afterLaunch("canvas", () => void alerts.sync());
    let away = AppState.currentState === "background";
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") away = true;
      else if (next === "active" && away) {
        away = false;
        void alerts.sync();
      }
    });
    return () => {
      cancel();
      subscription.remove();
      alerts.stop();
    };
  }, [alerts]);
  useEffect(() => clearAlertsAtSignOut(account), [account]);
  useAlertReplies(account, signIn, alerts, outbox, tappedReplies);

  // The actions keep one identity for the provider's life, so a screen that takes them doesn't render again with each
  // change here. Each reads the stores of the sign-in on screen, as the render it came from would; a stopped store
  // never sees a call.
  const latest = useRef({ open, list, signIn, workspaces });
  latest.current = { open, list, signIn, workspaces };
  const chooseWorkspace = useCallback(
    (workspaceId: string) => latest.current.open?.choose(workspaceId),
    [],
  );
  const preloadWorkspace = useCallback(
    (workspaceId: string) => {
      const { signIn: current, workspaces: shown } = latest.current;
      if (!current || shown.status !== "ready") return;
      const entry = shown.workspaces.find((each) => each.workspaceId === workspaceId);
      if (entry && entry.showOnPhone && entry.canOpen)
        void cache.restore(cacheScope(current, entry.workspaceId));
    },
    [cache],
  );
  const reloadWorkspaces = useCallback(() => latest.current.list?.reload(), []);
  const setShowOnPhone = useCallback(
    (workspaceId: string, showOnPhone: boolean) => {
      if (!showOnPhone) teardown.hide(workspaceId);
      latest.current.open?.setShowOnPhone(workspaceId, showOnPhone);
    },
    [teardown],
  );
  const [keepStores] = useState(() => keepFields<AccountStores>());
  const [keepStatus] = useState(() => keepFields<AccountStatus>());
  const storesValue = keepStores({
    account,
    signIn,
    outbox,
    captureQueue,
    sharedText,
    keptShares,
    data,
    notices,
    questions,
    wakes,
    agents,
    runner,
    apps,
    collections,
    livePages,
    alerts,
    workspaceList: list,
    cacheRows,
    drafts,
    answerDrafts,
    tappedReplies,
    unsentCaptures,
    sketchDrafts,
    pageDrafts,
    keptChanges,
    chooseWorkspace,
    preloadWorkspace,
    reloadWorkspaces,
    setShowOnPhone,
  });
  const statusValue = keepStatus({
    state,
    deletion,
    workspaces,
    currentWorkspaceId,
    choosingWorkspace: choosing,
  });
  return (
    <AccountContexts stores={storesValue} status={statusValue}>
      {children}
    </AccountContexts>
  );
}

/** The seam every screen reads the account through: AccountProvider fills it from the server, SampleAccount from memory. */
export function AccountContexts({
  stores,
  status,
  children,
}: {
  stores: AccountStores;
  status: AccountStatus;
  children: ReactNode;
}) {
  return (
    <StoresContext value={stores}>
      <StatusContext value={status}>{children}</StatusContext>
    </StoresContext>
  );
}

/** The account's stores and actions, which keep their identity while only the account's state changes. */
export function useAccountStores(): AccountStores {
  const stores = useContext(StoresContext);
  if (!stores) throw new Error("useAccountStores needs AccountProvider");
  return stores;
}

/** The account's state, its workspace list and the open workspace's id. */
export function useAccountStatus(): AccountStatus {
  const status = useContext(StatusContext);
  if (!status) throw new Error("useAccountStatus needs AccountProvider");
  return status;
}

/** Both the stores and the state. A screen that reads only stores uses useAccountStores instead. */
export function useAccount(): AccountValue {
  const stores = useAccountStores();
  const status = useAccountStatus();
  return useMemo(() => ({ ...stores, ...status }), [stores, status]);
}

/** The signed-in account's sign-in; only screens past AccountGate use it. */
export function useSignIn(): SignIn {
  const { signIn } = useAccountStores();
  if (!signIn) throw new Error("useSignIn needs a signed-in account");
  return signIn;
}

export function AccountGate({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const { account, state, deletion, outbox } = useAccount();
  const damaged = useOutboxState(outbox)?.status === "damaged";
  // Once Connect shows, it stays while a Sign out's delete has failed, even if a sign-in finishes meanwhile, so the
  // failure and Try again stay in sight. A Sign out that fails while signed in stays in Settings.
  const [onConnect, setOnConnect] = useState(false);
  const showConnect = state.status === "signed-out" || (onConnect && deletion !== "none");
  if (showConnect !== onConnect) setOnConnect(showConnect);
  if (state.status === "loading")
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg }}>
        <StatusBar style="auto" />
      </View>
    );
  if (state.status === "unreadable")
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg, justifyContent: "center", padding: 24 }}>
        <StatusBar style="auto" />
        <ProblemLine text={accountWords.savedUnreadable} onRetry={() => void account.restore()} />
        {damaged ? (
          <DamagedKept
            outbox={outbox}
            live={() => true}
            onDeleted={() => void account.restoreInFront()}
          />
        ) : null}
        {state.what === "sign-in" ? (
          <Button quiet label={accountWords.signInAgain} onPress={() => void account.startOver()} />
        ) : null}
      </View>
    );
  if (showConnect) return <Connect />;
  return children;
}
