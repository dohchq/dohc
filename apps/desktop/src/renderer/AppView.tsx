import { AppWindow, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { APP_VIEW_LIMIT, type AppViewVisitor } from "../ipc/bridgeContract";
import { KEEPABLE_COLLECTIONS_REFUSALS, readCollectionsRefusal } from "../ipc/errorWords";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { KEYBOARD_NAV_ATTRIBUTE } from "./keyboardNavigation";
import { openLinkExternally } from "./linkActivation";
import { hasBlockingModal } from "./modalFocus";
import { localLaunchUrl, openLocalApp } from "./OwnerAppPublication";
import { EmptyState, PrimaryButton, SecondaryButton } from "./ui/controls";
import { readColorScheme, useColorScheme } from "./useColorScheme";

type Api = ReturnType<typeof bridge>;
type AppViewEvent = Parameters<Parameters<Api["onAppViewEvent"]>[0]>[0];
type Shortcut = Extract<AppViewEvent, { kind: "shortcut" }>;
export type AppOpenCollection = Extract<AppViewEvent, { kind: "app-open-collection" }>;
type ReportError = (fallback: string, error: unknown, retry: (() => void) | null) => void;

/** The shell's Notices, by identity: a report replaces the row of the same identity, and clear takes it back. */
export type AppViewNotices = {
  report(notice: {
    identity: string;
    title?: string;
    message: string;
    cause?: unknown;
    /** Plain facts shown and copied as they are, such as an app's own error text, which dohc never reads as an error. */
    details?: ReadonlyArray<readonly [label: string, value: string]>;
    retry?: (() => void) | null;
    action?: { label: string; run: () => void; ends?: boolean };
  }): void;
  clear(identity: string): void;
  appNotice(notice: { appRoot: string; message: string; detail?: string }): void;
};

export const APP_OPEN_FAILED = "dohc could not open this app.";
export const APP_CRASHED = "This app stopped working.";
export const APP_LIMIT = APP_VIEW_LIMIT;
export const APP_SESSION_ENDED = "This app lost its connection to dohc.";
export const APP_DOWNLOAD_BLOCKED =
  "Apps in dohc cannot save files. Download it from your browser.";
const BROWSER_OPEN_FAILED = "dohc could not open this app in your browser.";
const LIVE_RELOAD_FAILED = "dohc could not turn on live reload.";
export const LIVE_BUILD_FAILED = "This update could not start. You can keep using this version.";
export const LIVE_CRASHED = "Your change stopped the app as it started. Save a fix to reload it.";
type LiveIssue =
  | { kind: "error" | "crashed"; message: string }
  | { kind: "review" }
  | { kind: "update" };
// A load the app replaced before it finished, such as a second click.
const LOAD_ABORTED = -3;

// Focus is on the page, or on the focused editor group's own area.
function focusWentNowhere(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active.matches('[data-focus-surface="editor"][data-active]')
  );
}

type ViewState =
  | { status: "checking" }
  // `ended`: this view had opened the app, so its approval ended since.
  | { status: "unapproved"; ended: boolean }
  // `launch` keys the webview, so each launch gets a new guest. `visitors`: the tab can run as a share link's visitor.
  | {
      status: "open";
      url: string;
      partition: string;
      launch: number;
      liveReload: boolean;
      autoUpdate: boolean;
      visitors: boolean;
    }
  | { status: "failed"; message: string; canKeep?: boolean };

export type AppView = ReturnType<typeof useAppView>;

/**
 * An approved owner app in this tab: one view of it in main, shown in a webview main guards. `approvals` changes after
 * anything that may change this device's approvals. While `holdFocus` is set, such as while the review dialog is open,
 * focus waits to move into the app.
 */
export function useAppView(options: {
  workspaceId: string;
  appRoot: string;
  versionId: string;
  enabled: boolean;
  visible: boolean;
  focused: boolean;
  focusRequest: number;
  canvasPlacementId?: string;
  agentId?: string;
  approvals: number;
  holdFocus: boolean;
  notices?: AppViewNotices | undefined;
  onOpenCollection?: ((request: AppOpenCollection) => void) | undefined;
  onOpenAccess?: (() => void) | undefined;
  /** After a press in the app: Settings at Agents, its chat with the agent, or a file from its folder. */
  onAgentSetup?: ((agentId: string | undefined) => void) | undefined;
  onOpenChat?: ((channelId: string) => void) | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
  reportError?: ReportError | undefined;
}) {
  const { workspaceId, appRoot, versionId, enabled } = options;
  const viewId = useRef(crypto.randomUUID()).current;
  const failureId = `app-view:${viewId}`;
  const sessionId = `app-view-session:${viewId}`;
  const downloadId = `app-view-download:${viewId}`;
  const [state, setState] = useState<ViewState>({ status: "checking" });
  const [loading, setLoading] = useState(false);
  const [painted, setPainted] = useState(false);
  // The app's own document has loaded in the frame the bootstrap page made, or the session ended.
  const [framed, setFramed] = useState(false);
  const [ended, setEnded] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [publicationId, setPublicationId] = useState<string | null>(null);
  // Live reload is per tab and never remembered: each open starts with it off.
  const [liveReload, setLiveReload] = useState(false);
  const [liveIssue, setLiveIssue] = useState<LiveIssue | null>(null);
  const liveReloadOn = useRef(liveReload);
  liveReloadOn.current = liveReload;
  // The share-link visitor the owner runs the app as, per tab. None: the owner.
  const [visitor, setVisitor] = useState<AppViewVisitor | undefined>(undefined);
  const visitorRef = useRef(visitor);
  const theme = useColorScheme();
  const webview = useRef<Electron.WebviewTag | null>(null);
  const toolbarStart = useRef<HTMLButtonElement | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const stateRef = useRef(state);
  stateRef.current = state;
  const request = useRef(0);
  const launches = useRef(0);
  const alive = useRef(false);
  const opened = useRef(false);
  const sessionEnded = useRef(false);
  const relaunchWhenShown = useRef(false);
  const wantsFocus = useRef(false);
  const sentAgent = useRef<string | undefined>(options.agentId);

  const tryFocus = useCallback(() => {
    const { holdFocus, focused, visible } = latest.current;
    if (!wantsFocus.current || holdFocus || !focused || !visible || !webview.current) return;
    wantsFocus.current = false;
    // A widget can finish loading after someone moved to a canvas control.
    // Focusing the guest then can dismiss the menu they're opening.
    if (latest.current.canvasPlacementId && !focusWentNowhere()) return;
    if (hasBlockingModal()) return;
    // Shift+Tab passes through the page's end stop into the app's last control.
    if (!document.activeElement?.matches("[data-app-stop]")) webview.current.focus();
  }, []);

  // Approving the app opens it here, and focus follows it in. An approval made while the app is open, such as of a
  // changed version, opens that version once the open one's approval ends. One made after the app failed, such as of
  // a fix for its crash, opens it again.
  const approvalsSeen = useRef(options.approvals);

  const fail = useCallback(
    (message: string, cause: unknown, details?: ReadonlyArray<readonly [string, string]>) => {
      // A live reload change still waiting on main belongs to the app that just failed.
      request.current += 1;
      approvalsSeen.current = latest.current.approvals;
      setState({ status: "failed", message });
      setLoading(false);
      latest.current.notices?.report({
        identity: failureId,
        message,
        ...(cause === undefined ? {} : { cause }),
        ...(details ? { details } : {}),
        retry: () => void launchRef.current(),
      });
    },
    [failureId],
  );

  const launch = useCallback(async () => {
    if (!alive.current) return;
    const mine = ++request.current;
    const { workspaceId, appRoot, versionId, notices } = latest.current;
    const openAgentId = latest.current.agentId;
    sentAgent.current = openAgentId;
    const current = () =>
      alive.current &&
      mine === request.current &&
      latest.current.workspaceId === workspaceId &&
      latest.current.appRoot === appRoot &&
      latest.current.versionId === versionId;
    sessionEnded.current = false;
    setState({ status: "checking" });
    setLoading(false);
    setPainted(false);
    setFramed(false);
    setEnded(false);
    setCanGoBack(false);
    setCanGoForward(false);
    setLiveReload(false);
    setLiveIssue(null);
    try {
      const result = await bridge().appView({
        action: "open",
        workspaceId,
        appRoot,
        versionId,
        viewId,
        colorScheme: readColorScheme(),
        inEditorTab:
          !latest.current.canvasPlacementId && latest.current.onOpenCollection !== undefined,
        ...(latest.current.canvasPlacementId && {
          canvasPlacementId: latest.current.canvasPlacementId,
        }),
        ...(openAgentId && { agentId: openAgentId }),
        ...(visitorRef.current && { visitor: visitorRef.current }),
      });
      if (!current()) return;
      if (result.kind === "unapproved" && result.viewId === viewId) {
        notices?.clear(failureId);
        setState({ status: "unapproved", ended: opened.current });
        return;
      }
      if (result.kind !== "opened" || result.viewId !== viewId || !localLaunchUrl(result.url))
        throw new Error(APP_OPEN_FAILED);
      opened.current = true;
      notices?.clear(failureId);
      notices?.clear(sessionId);
      if (!result.visitors) setVisitor((visitorRef.current = undefined));
      setPublicationId(result.publicationId);
      setLoading(true);
      setState({
        status: "open",
        url: result.url,
        partition: result.partition,
        launch: ++launches.current,
        liveReload: result.liveReload,
        autoUpdate: result.autoUpdate === true,
        visitors: result.visitors,
      });
      if (latest.current.agentId !== openAgentId) {
        sentAgent.current = latest.current.agentId;
        void bridge()
          .appView({
            action: "agent",
            workspaceId,
            viewId,
            agentId: latest.current.agentId ?? null,
          })
          .catch(() => undefined);
      }
    } catch (error) {
      if (!current()) return;
      const refusal = latest.current.canvasPlacementId && readCollectionsRefusal(error);
      if (refusal) {
        if (!KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind))
          return fail(refusal.words, error);
        notices?.clear(failureId);
        setState({ status: "failed", message: refusal.words, canKeep: true });
        return;
      }
      const detail = ipcErrorMessage(error, "");
      fail(detail.includes(APP_LIMIT) ? detail : APP_OPEN_FAILED, error);
    }
  }, [fail, failureId, sessionId, viewId]);
  const launchRef = useRef(launch);
  launchRef.current = launch;

  // One view per app this page shows. Closing it, or showing another app, ends the view and its session.
  useEffect(() => {
    if (!enabled) return;
    alive.current = true;
    opened.current = false;
    relaunchWhenShown.current = false;
    wantsFocus.current = latest.current.focused;
    setPublicationId(null);
    setVisitor((visitorRef.current = undefined));
    void launch();
    return () => {
      alive.current = false;
      request.current += 1;
      void bridge()
        .appView({ action: "close", workspaceId, viewId })
        .catch(() => undefined);
      // Their Try again, Reload and Open in browser act on this view.
      latest.current.notices?.clear(failureId);
      latest.current.notices?.clear(sessionId);
      latest.current.notices?.clear(downloadId);
    };
  }, [enabled, workspaceId, appRoot, versionId, launch, viewId, failureId, sessionId, downloadId]);

  const reload = useCallback(() => {
    if (stateRef.current.status === "failed" || sessionEnded.current) void launch();
    else webview.current?.reload();
  }, [launch]);

  const openInBrowser = useCallback(async () => {
    if (!publicationId || !alive.current) return;
    const { workspaceId, appRoot, reportError } = latest.current;
    const current = () =>
      alive.current &&
      latest.current.workspaceId === workspaceId &&
      latest.current.appRoot === appRoot;
    const again = () => void openInBrowserRef.current();
    try {
      await openLocalApp(bridge(), workspaceId, publicationId, current);
    } catch (cause) {
      if (current()) reportError?.(BROWSER_OPEN_FAILED, cause, again);
    }
  }, [publicationId]);
  const openInBrowserRef = useRef(openInBrowser);
  openInBrowserRef.current = openInBrowser;

  const toggleLiveReload = useCallback(async () => {
    if (!alive.current || stateRef.current.status !== "open") return;
    const mine = request.current;
    const { workspaceId, reportError } = latest.current;
    const on = !liveReload;
    try {
      if (on) setLiveIssue(null);
      const result = await bridge().appView({ action: "liveReload", workspaceId, viewId, on });
      if (!alive.current || mine !== request.current) return;
      if (result.kind === "liveReload" && result.on !== on) return;
      setLiveReload(on);
      if (!on) setLiveIssue(null);
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      // Turning it off closed the tab's app when the approved one couldn't open again.
      if (on) reportError?.(LIVE_RELOAD_FAILED, cause, null);
      else fail(APP_OPEN_FAILED, cause);
    }
  }, [fail, liveReload, viewId]);

  // Opens the app again as this visitor, or with none as the owner.
  const viewAs = useCallback(
    (next: AppViewVisitor | undefined) => {
      setVisitor((visitorRef.current = next));
      void launch();
    },
    [launch],
  );

  const navigate = useCallback((direction: "back" | "forward") => {
    const element = webview.current;
    if (!element) return;
    if (direction === "back" && element.canGoBack()) element.goBack();
    if (direction === "forward" && element.canGoForward()) element.goForward();
  }, []);

  // Keys typed in the app never reach dohc's window. Main forwards these, and dohc handles them as if they had.
  const onShortcut = useCallback(
    (event: Shortcut) => {
      const primary = event.ctrlKey || event.metaKey;
      if (event.key === "F5" || (primary && event.key.toLowerCase() === "r")) reload();
      else if (event.altKey && event.key === "ArrowLeft") navigate("back");
      else if (event.altKey && event.key === "ArrowRight") navigate("forward");
      else if (event.key === "F6") {
        // F6 moves with the keyboard, so the toolbar shows where focus landed.
        document.documentElement.toggleAttribute(KEYBOARD_NAV_ATTRIBUTE, true);
        const reload = toolbarStart.current;
        const tools = reload?.closest("[data-app-tools=compact]");
        (
          tools?.querySelector<HTMLElement>("button[data-status]:not(:disabled)") ?? reload
        )?.focus();
      } else {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: event.key,
            code: event.code,
            ctrlKey: event.ctrlKey,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            metaKey: event.metaKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    },
    [navigate, reload],
  );

  useEffect(() => {
    if (!enabled) return;
    return bridge().onAppViewEvent((event) => {
      if (event.viewId !== viewId || !alive.current) return;
      const { notices } = latest.current;
      if (event.kind === "approval-ended") {
        request.current += 1;
        notices?.clear(failureId);
        notices?.clear(sessionId);
        notices?.clear(downloadId);
        setLoading(false);
        const wasOpen = stateRef.current.status === "open";
        setState({ status: "unapproved", ended: true });
        if (wasOpen && latest.current.visible && approvalsSeen.current === latest.current.approvals)
          void launchRef.current();
      } else if (event.kind === "session-ended") {
        // Never tear down a page the person is using. A hidden one opens again when it shows.
        if (!latest.current.visible) {
          relaunchWhenShown.current = true;
          return;
        }
        sessionEnded.current = true;
        setEnded(true);
        notices?.report({
          identity: sessionId,
          message: APP_SESSION_ENDED,
          retry: null,
          action: { label: "Reload", run: () => void launchRef.current(), ends: true },
        });
      } else if (event.kind === "download-blocked") {
        notices?.report({
          identity: downloadId,
          title: `dohc did not download ${event.filename}`,
          message: APP_DOWNLOAD_BLOCKED,
          retry: null,
          action: {
            label: "Open in browser",
            run: () => void openInBrowserRef.current(),
            ends: true,
          },
        });
      } else if (event.kind === "app-notice") {
        notices?.appNotice({
          appRoot,
          message: event.message,
          ...(event.detail ? { detail: event.detail } : {}),
        });
      } else if (event.kind === "app-crashed") {
        // Under live reload the next save relaunches the app, so the crash shows as that save's issue.
        if (liveReloadOn.current) setLiveIssue({ kind: "crashed", message: event.message });
        else fail(APP_CRASHED, undefined, [["App error", event.message]]);
      } else if (event.kind === "live-reloaded") {
        setLiveIssue(null);
      } else if (event.kind === "live-error") {
        setLiveIssue({ kind: "error", message: event.message });
      } else if (event.kind === "live-update-ready") {
        setLiveIssue({ kind: "update" });
      } else if (event.kind === "live-needs-review") {
        setLiveIssue({ kind: "review" });
      } else if (event.kind === "app-open-collection") {
        // Main sends it only for a press in this app while it has focus, which leaves `focused` as it was.
        if (latest.current.visible && !hasBlockingModal()) latest.current.onOpenCollection?.(event);
      } else if (event.kind === "app-visitor") {
        viewAs(event.visitor);
      } else if (event.kind === "app-open-access") {
        if (latest.current.visible && !hasBlockingModal()) latest.current.onOpenAccess?.();
      } else if (event.kind === "app-agent-setup") {
        if (latest.current.visible && !hasBlockingModal())
          latest.current.onAgentSetup?.(event.agentId);
      } else if (event.kind === "app-open-chat") {
        // The message saved, so its chat opens even if a dialog came up while it sent.
        if (latest.current.visible) latest.current.onOpenChat?.(event.channelId);
      } else if (event.kind === "app-open-file") {
        if (latest.current.visible && !hasBlockingModal()) latest.current.onOpenFile?.(event.path);
      } else if (event.kind === "external-link") {
        void openLinkExternally(event.url);
      } else if (event.kind === "shortcut") {
        onShortcut(event);
      }
    });
  }, [enabled, appRoot, viewId, failureId, sessionId, downloadId, onShortcut, fail, viewAs]);

  useEffect(() => {
    if (!options.visible) return;
    if (!relaunchWhenShown.current && stateRef.current.status !== "unapproved") return;
    relaunchWhenShown.current = false;
    void launch();
  }, [options.visible, launch]);

  const sentTheme = useRef(theme);
  useEffect(() => {
    if (sentTheme.current === theme) return;
    sentTheme.current = theme;
    if (!enabled) return;
    void bridge()
      .appView({ action: "colorScheme", workspaceId, colorScheme: theme })
      .catch(() => undefined);
  }, [enabled, theme, workspaceId]);

  useEffect(() => {
    if (!enabled || state.status !== "open") return;
    if (sentAgent.current === options.agentId) return;
    sentAgent.current = options.agentId;
    void bridge()
      .appView({
        action: "agent",
        workspaceId,
        viewId,
        agentId: options.agentId ?? null,
      })
      .catch(() => undefined);
  }, [enabled, options.agentId, state.status, viewId, workspaceId]);

  // Switching to the tab puts focus in the app. Focus that only makes the app's group the focused one, such as Tab
  // onto the group's tabs or a click on its toolbar, stays where it went. Focus that went nowhere when the other group
  // closed, to the page or to this group's own area, goes to the app.
  const wasVisible = useRef(options.visible);
  useEffect(() => {
    const switched = !wasVisible.current;
    wasVisible.current = options.visible;
    // Focus that moved elsewhere before the app finished opening stays there.
    if (!options.focused) {
      wantsFocus.current = false;
      return;
    }
    if (!switched && !focusWentNowhere()) return;
    wantsFocus.current = true;
    if (switched) {
      tryFocus();
      return;
    }
    // A press on the group's blank area makes it the focused one before the browser focuses that area, and focus
    // stays where the person pressed. Focus that something put back, such as a closing palette, stays there too.
    const press = () => {
      wantsFocus.current = false;
    };
    document.addEventListener("mousedown", press, { capture: true, once: true });
    const later = setTimeout(() => {
      document.removeEventListener("mousedown", press, true);
      if (focusWentNowhere()) tryFocus();
      else wantsFocus.current = false;
    });
    return () => {
      clearTimeout(later);
      document.removeEventListener("mousedown", press, true);
    };
  }, [options.visible, options.focused, tryFocus]);
  // A click on the app's tab, or Enter or Space on it, puts focus in the app, also when the tab was already shown.
  const pressSeen = useRef(options.focusRequest);
  useEffect(() => {
    if (pressSeen.current === options.focusRequest) return;
    pressSeen.current = options.focusRequest;
    if (!options.focusRequest) return;
    wantsFocus.current = true;
    tryFocus();
  }, [options.focusRequest, tryFocus]);
  useEffect(() => {
    if (!options.holdFocus) tryFocus();
  }, [options.holdFocus, tryFocus]);

  useEffect(() => {
    if (state.status !== "unapproved" && state.status !== "failed") return;
    if (approvalsSeen.current === options.approvals) return;
    approvalsSeen.current = options.approvals;
    wantsFocus.current = true;
    void launch();
  }, [options.approvals, state.status, launch]);

  const attach = useCallback(
    (element: Electron.WebviewTag | null) => {
      if (!element) return;
      webview.current = element;
      const syncHistory = () => {
        setCanGoBack(Boolean(element.canGoBack?.()));
        setCanGoForward(Boolean(element.canGoForward?.()));
      };
      const started = () => setLoading(true);
      const stopped = () => {
        setLoading(false);
        setPainted(true);
        syncHistory();
      };
      // The app's document is the srcdoc frame the bootstrap page adds. That frame first reports a blank document loading.
      let srcdoc = false;
      const navigated = (event: Event) => {
        const { isMainFrame, url } = event as Electron.DidFrameNavigateEvent;
        srcdoc ||= !isMainFrame && url === "about:srcdoc";
      };
      const framed = (event: Event) =>
        srcdoc && !(event as Electron.DidFrameFinishLoadEvent).isMainFrame && setFramed(true);
      const failed = (event: Event) => {
        const { isMainFrame, errorCode, errorDescription } = event as Electron.DidFailLoadEvent;
        if (!isMainFrame || errorCode === LOAD_ABORTED) return;
        fail(APP_OPEN_FAILED, new Error(`${errorDescription} (${errorCode})`));
      };
      const gone = (event: Event) =>
        fail(
          APP_CRASHED,
          new Error(
            `Reason: ${(event as Electron.RenderProcessGoneEvent).details?.reason ?? "unknown"}`,
          ),
        );
      element.addEventListener("did-start-loading", started);
      element.addEventListener("did-stop-loading", stopped);
      element.addEventListener("did-frame-navigate", navigated);
      element.addEventListener("did-frame-finish-load", framed);
      element.addEventListener("did-navigate", syncHistory);
      element.addEventListener("did-navigate-in-page", syncHistory);
      element.addEventListener("did-fail-load", failed);
      element.addEventListener("render-process-gone", gone);
      tryFocus();
      return () => {
        element.removeEventListener("did-start-loading", started);
        element.removeEventListener("did-stop-loading", stopped);
        element.removeEventListener("did-frame-navigate", navigated);
        element.removeEventListener("did-frame-finish-load", framed);
        element.removeEventListener("did-navigate", syncHistory);
        element.removeEventListener("did-navigate-in-page", syncHistory);
        element.removeEventListener("did-fail-load", failed);
        element.removeEventListener("render-process-gone", gone);
        if (webview.current === element) webview.current = null;
      };
    },
    [fail, tryFocus],
  );

  return {
    viewId,
    state,
    loading,
    painted,
    framed,
    ended,
    attach,
    toolbarStart,
    canGoBack: state.status === "open" && canGoBack,
    canGoForward: state.status === "open" && canGoForward,
    canReload: state.status === "open" || state.status === "failed",
    canOpenInBrowser:
      publicationId !== null && (state.status === "open" || state.status === "failed"),
    ownerPublicationId: state.status === "open" && !visitor ? publicationId : null,
    reload,
    stop: () => webview.current?.stop(),
    relaunch: () => void launch(),
    applyUpdate: () => {
      const mine = request.current;
      const { workspaceId, reportError } = latest.current;
      void bridge()
        .appView({ action: "liveReload", workspaceId, viewId, on: true, applyUpdate: true })
        .catch((cause) => {
          if (alive.current && mine === request.current)
            reportError?.(LIVE_RELOAD_FAILED, cause, null);
        });
    },
    openInBrowser,
    navigate,
    liveReload,
    liveIssue,
    toggleLiveReload,
    visitor,
    viewAs,
  };
}

/** The tab's body under its toolbar. Only this part changes with the app's state. */
export function AppViewBody(props: { view: AppView; onReview: () => void }) {
  const { view } = props;
  const { state } = view;
  if (state.status === "checking")
    return (
      <div data-testid="app-view-checking" className="relative flex-1 bg-bg">
        <div
          role="progressbar"
          aria-label="Opening app"
          className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
        >
          <div className="dohc-progress-slide h-full bg-accent" />
        </div>
      </div>
    );
  if (state.status === "failed") {
    return (
      <EmptyState
        data-testid="app-view-retry"
        icon={TriangleAlert}
        tone="danger"
        title={state.message}
      >
        <SecondaryButton onClick={view.relaunch}>Try again</SecondaryButton>
      </EmptyState>
    );
  }
  if (state.status === "unapproved") {
    return (
      <EmptyState
        data-testid="app-view-unapproved"
        icon={AppWindow}
        title={
          state.ended
            ? "Access ended. Choose what this app can use to open it again."
            : "Choose what this app can use before it opens."
        }
      >
        <PrimaryButton data-testid="app-view-review" onClick={props.onReview}>
          App access
        </PrimaryButton>
      </EmptyState>
    );
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {view.liveIssue ? (
        <div
          role="status"
          data-testid="app-view-live-issue"
          className="flex items-start gap-2 border-b border-line bg-bg px-3 py-1.5 text-xs"
        >
          {view.liveIssue.kind === "update" || view.liveIssue.kind === "review" ? (
            <RefreshCw size={13} aria-hidden className="mt-0.5 shrink-0 text-muted" />
          ) : (
            <TriangleAlert size={13} aria-hidden className="mt-0.5 shrink-0 text-danger" />
          )}
          {view.liveIssue.kind === "update" ? (
            <>
              <span className="flex-1">Update ready. Save your work before reloading.</span>
              <SecondaryButton size="compact" onClick={view.applyUpdate}>
                Reload app
              </SecondaryButton>
            </>
          ) : view.liveIssue.kind === "review" ? (
            <>
              <span className="flex-1">
                An update needs your permission. You can keep using this version.
              </span>
              <SecondaryButton size="compact" onClick={props.onReview}>
                App access
              </SecondaryButton>
            </>
          ) : (
            <div className="min-w-0 flex-1">
              <p>{view.liveIssue.kind === "crashed" ? LIVE_CRASHED : LIVE_BUILD_FAILED}</p>
              <pre className="mt-1 max-h-32 overflow-auto font-mono whitespace-pre-wrap text-subtle select-text">
                {view.liveIssue.message}
              </pre>
            </div>
          )}
        </div>
      ) : null}
      {/* Main attaches only this view's loopback address in this view's partition. */}
      <webview
        key={state.launch}
        ref={view.attach}
        data-testid="app-view-webview"
        data-cv-view={view.viewId}
        src={state.url}
        partition={state.partition}
        className={`min-h-0 flex-1 bg-bg ${view.painted ? "" : "opacity-0"}`}
      />
      {view.loading ? (
        <div
          data-testid="app-view-loading"
          role="progressbar"
          aria-label="Loading app"
          className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
        >
          <div className="dohc-progress-slide h-full bg-accent" />
        </div>
      ) : null}
    </div>
  );
}
