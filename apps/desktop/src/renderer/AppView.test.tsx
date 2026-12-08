// @vitest-environment jsdom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { SitePackageInfo } from "../ipc/bridgeContract";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "../ipc/ownerAppPublicationContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { deferred } from "../testing/deferred";
import { APP_CRASHED, APP_LIMIT, APP_OPEN_FAILED } from "./AppView";
import { ARRIVAL_ALONE_MS, SitePreviewPage } from "./SitePreviewPage";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

type OpenRequest = {
  action: "open";
  workspaceId: string;
  appRoot: string;
  viewId: string;
  colorScheme: "light" | "dark";
  inEditorTab: boolean;
};
type AppViewRequest =
  | OpenRequest
  | { action: "close"; workspaceId: string; viewId: string }
  | { action: "colorScheme"; workspaceId: string; colorScheme: "light" | "dark" };
type AppViewResult =
  | { kind: "opened"; viewId: string; publicationId: string; url: string; partition: string }
  | { kind: "unapproved"; viewId: string }
  | { kind: "closed"; viewId: string }
  | { kind: "colorScheme" };
type AppViewEvent =
  | { viewId: string; kind: "approval-ended" }
  | { viewId: string; kind: "session-ended" }
  | { viewId: string; kind: "download-blocked"; filename: string }
  | { viewId: string; kind: "external-link"; url: string }
  | { viewId: string; kind: "app-notice"; message: string; detail?: string }
  | {
      viewId: string;
      kind: "app-open-collection";
      datasetPath: string;
      datasetId: string;
      tableId: string;
      history: boolean;
    }
  | {
      viewId: string;
      kind: "shortcut";
      key: string;
      code: string;
      ctrlKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      metaKey: boolean;
    };

const ownerApp: SitePackageInfo = {
  root: "preorders",
  title: "Preorders",
  kind: "static",
  confidence: "high",
  entryPath: null,
  configPath: null,
  packagePath: null,
  packageManager: null,
  scripts: {},
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: [],
  sourceFiles: ["preorders/dohc.json", "preorders/app.publish.json", "preorders/frontend.js"],
  shareManifest: { ok: false, reason: "no-runnable-artifact" },
  diagnostics: [],
  authority: { kind: "workspace" },
};
const staticApp: SitePackageInfo = {
  ...ownerApp,
  root: "report",
  title: "Report",
  entryPath: "report/index.html",
  sourceFiles: ["report/index.html"],
  shareManifest: { ok: true, manifest: { entryPath: "report/index.html", assets: [] } },
};
const publicationId = "d".repeat(64);
const prepared: Extract<OwnerAppPublicationResult, { kind: "prepared" }> = {
  kind: "prepared",
  approvalId: "af28e679-fb6e-4b69-b852-c6f643e5d7ac",
  candidateDigest: "a".repeat(64),
  appRoot: "preorders",
  versionId: "main",
  sourceRevision: "b".repeat(64),
  sourcePaths: ["preorders/frontend.js"],
  likelySecrets: [],
  capabilities: [],
  externalNetwork: true,
  local: true,
};

let approved = true;
let launches = 0;
const opened = (request: OpenRequest): AppViewResult => ({
  kind: "opened",
  viewId: request.viewId,
  publicationId,
  url: `http://127.0.0.1:4310${++launches}/`,
  partition: `dohc-app-view-${request.viewId}`,
});
const appView = vi.fn(async (request: AppViewRequest): Promise<AppViewResult> => {
  if (request.action === "open")
    return approved ? opened(request) : { kind: "unapproved", viewId: request.viewId };
  if (request.action === "close") return { kind: "closed", viewId: request.viewId };
  return { kind: "colorScheme" };
});
const eventListeners = new Set<(event: AppViewEvent) => void>();
function emit(event: AppViewEvent) {
  act(() => {
    for (const listener of eventListeners) listener(event);
  });
}
async function publication(
  request: OwnerAppPublicationRequest,
): Promise<OwnerAppPublicationResult> {
  if (request.action === "listLocal") return { kind: "localListed", publications: [] };
  if (request.action === "list") return { kind: "listed", publications: [], nextCursor: null };
  if (request.action === "prepareLocal") return prepared;
  if (request.action === "approve") {
    approved = true;
    return { kind: "published", publicationId, authorityRevision: 1, local: true };
  }
  if (request.action === "launchLocal")
    return { kind: "localLaunched", publicationId, url: "http://127.0.0.1:43123/" };
  return { kind: "cancelled" };
}
const publishOwnerApp = vi.fn(publication);
const api = {
  getSitePackage: vi.fn(async ({ path }: { path: string }) =>
    path === "report" ? staticApp : { ...ownerApp, root: path },
  ),
  getWorkspaceSettings: vi.fn(async () => ({
    settings: DEFAULT_WORKSPACE_SETTINGS,
    source: "default" as const,
  })),
  startSitePreview: vi.fn(async () => ({
    siteRoot: "report",
    mode: "static" as const,
    url: "http://127.0.0.1:49152/",
    logs: [],
    exited: false,
    generation: 1,
  })),
  getSitePreviewLogs: vi.fn(async () => ({ logs: [], exited: false })),
  stopSitePreview: vi.fn(async () => undefined),
  onSitePreviewReplaced: vi.fn(() => () => undefined),
  readWorkspaceTrust: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: true,
  })),
  onWorkspaceTrustChanged: vi.fn(() => () => undefined),
  openExternalUrl: vi.fn(async () => undefined),
  appView,
  onAppViewEvent: vi.fn((listener: (event: AppViewEvent) => void) => {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }),
  publishOwnerApp,
  onLocalAppsChanged: vi.fn(() => () => undefined),
  listRelayShareLinks: vi.fn(async () => ({
    supportedLinkAccess: ["view"],
    links: [],
    independentGrants: [],
  })),
  cloudStatus: vi.fn(async () => ({ connected: false, workspaceSynced: false })),
};

// jsdom has no <webview>: it renders as an unknown element, so these stand in for Electron's methods.
const guest = {
  reload: vi.fn(),
  stop: vi.fn(),
  goBack: vi.fn(),
  goForward: vi.fn(),
  canGoBack: vi.fn(() => true),
  canGoForward: vi.fn(() => true),
  focus: vi.fn(),
};
const prototype = HTMLUnknownElement.prototype as unknown as Record<string, unknown>;
function webview() {
  return screen.getByTestId("app-view-webview");
}
function fire(type: string, fields: Record<string, unknown> = {}) {
  act(() => {
    webview().dispatchEvent(Object.assign(new Event(type), fields));
  });
}
async function openedView() {
  await screen.findByTestId("app-view-webview");
  fire("did-stop-loading");
}
const viewIdOf = () =>
  (appView.mock.calls.find(([request]) => request.action === "open")![0] as OpenRequest).viewId;
const opens = () => appView.mock.calls.filter(([request]) => request.action === "open").length;
const toolbar = () => within(screen.getByTestId("site-preview-page").querySelector("header")!);

const notices = { report: vi.fn(), clear: vi.fn(), appNotice: vi.fn() };
function Page(props: Partial<ComponentProps<typeof SitePreviewPage>>) {
  return (
    <SitePreviewPage
      workspaceId="ws-shop"
      siteRoot="preorders"
      notices={notices}
      focused
      onShowSource={() => undefined}
      onShareSite={() => undefined}
      {...props}
    />
  );
}

describe("an owner app in its tab", () => {
  beforeEach(() => {
    approved = true;
    launches = 0;
    vi.stubGlobal("dohcDesktop", api);
    Object.assign(prototype, guest);
    document.documentElement.dataset.theme = "light";
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    for (const name of Object.keys(guest)) delete prototype[name];
    guest.canGoBack.mockReturnValue(true);
    guest.canGoForward.mockReturnValue(true);
    publishOwnerApp.mockImplementation(publication);
  });

  it("shows dohc's paper while it checks, then loads the app in a guarded webview", async () => {
    const answer = deferred<AppViewResult>();
    appView.mockImplementationOnce(() => answer.promise);
    render(<Page />);
    expect(await screen.findByTestId("app-view-checking")).toBeTruthy();
    expect((screen.getByTestId("app-view-reload") as HTMLButtonElement).disabled).toBe(true);
    // The paper renders before the effect that asks to open the app.
    await waitFor(() =>
      expect(appView).toHaveBeenCalledWith(expect.objectContaining({ action: "open" })),
    );
    const request = appView.mock.calls[0]![0] as OpenRequest;
    expect(request).toEqual({
      action: "open",
      workspaceId: "ws-shop",
      appRoot: "preorders",
      versionId: "main",
      viewId: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
      colorScheme: "light",
      inEditorTab: false,
    });
    await act(async () => answer.resolve(opened(request)));
    const view = webview();
    expect(view.getAttribute("src")).toBe("http://127.0.0.1:43101/");
    expect(view.getAttribute("partition")).toBe(`dohc-app-view-${request.viewId}`);
    expect(view.className).toContain("bg-bg");
    expect(view.className).toContain("opacity-0");
    expect(screen.getByTestId("app-view-loading").className).toContain("dohc-reveal-if-slow");
    await userEvent.setup().click(screen.getByRole("button", { name: "Stop loading" }));
    expect(guest.stop).toHaveBeenCalledOnce();
    fire("did-stop-loading");
    expect(webview().className).not.toContain("opacity-0");
    expect(screen.queryByTestId("app-view-loading")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Reload app" }));
    expect(guest.reload).toHaveBeenCalledOnce();
    fire("did-start-loading");
    expect(screen.getByRole("button", { name: "Stop loading" })).toBe(
      screen.getByTestId("app-view-reload"),
    );
  });

  it("opens the app here once it is approved, and moves focus into it as the review closes", async () => {
    approved = false;
    const user = userEvent.setup();
    render(<Page />);
    await user.click(await screen.findByRole("button", { name: "Review and open app" }));
    const approve = (await screen.findByRole("button", {
      name: "Approve and open",
    })) as HTMLButtonElement;
    await waitFor(() => expect(approve.disabled).toBe(false));
    await user.click(approve);
    await screen.findByTestId("app-view-webview");
    expect(opens()).toBe(2);
    expect(screen.queryByTestId("app-publication-dialog")).toBeNull();
    await waitFor(() => expect(guest.focus).toHaveBeenCalled());
    expect(guest.focus.mock.contexts.at(-1)).toBe(webview());
  });

  it("shows the review only while its page is visible", async () => {
    approved = false;
    const { rerender } = render(<Page />);
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Review and open app" }));
    await screen.findByTestId("app-publication-dialog");
    rerender(<Page visible={false} />);
    expect(screen.queryByTestId("app-publication-dialog")).toBeNull();
    rerender(<Page visible />);
    expect(await screen.findByTestId("app-publication-dialog")).toBeTruthy();
  });

  it("says whether it runs an app view once its app loads or fails to", async () => {
    const onRunsAppView = vi.fn();
    render(<Page onRunsAppView={onRunsAppView} />);
    await waitFor(() => expect(onRunsAppView).toHaveBeenLastCalledWith(true));
    cleanup();
    api.getSitePackage.mockRejectedValueOnce(new Error("folder gone"));
    render(<Page onRunsAppView={onRunsAppView} />);
    await waitFor(() => expect(onRunsAppView).toHaveBeenLastCalledWith(false));
  });

  it("fails on a main-frame load error or a crash, and ignores aborts and subframes", async () => {
    render(<Page />);
    await openedView();
    fire("did-fail-load", { isMainFrame: true, errorCode: -3, errorDescription: "ERR_ABORTED" });
    fire("did-fail-load", {
      isMainFrame: false,
      errorCode: -105,
      errorDescription: "ERR_NAME_NOT_RESOLVED",
    });
    expect(notices.report).not.toHaveBeenCalled();
    fire("did-fail-load", {
      isMainFrame: true,
      errorCode: -102,
      errorDescription: "ERR_CONNECTION_REFUSED",
    });
    expect(within(screen.getByTestId("app-view-retry")).getByText(APP_OPEN_FAILED)).toBeTruthy();
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
    expect(notices.report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: APP_OPEN_FAILED }),
    );
    await userEvent.setup().click(screen.getByTestId("app-view-reload"));
    await openedView();
    expect(opens()).toBe(2);
    fire("render-process-gone", { details: { reason: "crashed", exitCode: 1 } });
    expect(notices.report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: APP_CRASHED }),
    );
    expect(within(screen.getByTestId("app-view-retry")).getByText(APP_CRASHED)).toBeTruthy();
  });

  it("says to close another app when too many are open, and Try again opens it", async () => {
    appView.mockRejectedValueOnce(new Error(APP_LIMIT));
    render(<Page />);
    const failed = within(await screen.findByTestId("app-view-retry"));
    expect(failed.getByText(APP_LIMIT)).toBeTruthy();
    await userEvent.setup().click(failed.getByRole("button", { name: "Try again" }));
    await openedView();
    expect(opens()).toBe(2);
  });

  it("closes the app when its approval ends, and says so after a relaunch finds it unapproved", async () => {
    render(<Page />);
    await openedView();
    emit({ viewId: viewIdOf(), kind: "download-blocked", filename: "receipt.pdf" });
    const [download] = notices.report.mock.calls.map(([notice]) => notice);
    approved = false;
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    expect(notices.clear).toHaveBeenCalledWith(download.identity);
    expect(
      await screen.findByText("This app's approval ended. Review it to open again."),
    ).toBeTruthy();
    expect(opens()).toBe(2);
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
    expect((screen.getByTestId("app-view-reload") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("app-view-open-browser") as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    approved = true;
    render(<Page />);
    await openedView();
    fire("render-process-gone", { details: { reason: "crashed", exitCode: 1 } });
    approved = false;
    await userEvent
      .setup()
      .click(
        within(screen.getByTestId("app-view-retry")).getByRole("button", { name: "Try again" }),
      );
    expect(
      await screen.findByText("This app's approval ended. Review it to open again."),
    ).toBeTruthy();
  });

  it("opens a newer approved revision without review when the old approval ends", async () => {
    render(<Page />);
    await openedView();
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    await waitFor(() => expect(opens()).toBe(2));
    await openedView();
    expect(webview().getAttribute("src")).toBe("http://127.0.0.1:43102/");
    expect(screen.queryByText("This app's approval ended. Review it to open again.")).toBeNull();
  });

  it("moves focus into a version approved here once the open one's approval ends", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await openedView();
    await user.click(screen.getByTestId("app-view-review"));
    const approve = (await screen.findByRole("button", {
      name: /^Approve/,
    })) as HTMLButtonElement;
    await waitFor(() => expect(approve.disabled).toBe(false));
    await user.click(approve);
    await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());
    guest.focus.mockClear();
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    await waitFor(() => expect(opens()).toBe(2));
    await openedView();
    await waitFor(() => expect(guest.focus).toHaveBeenCalled());
    expect(guest.focus.mock.contexts.at(-1)).toBe(webview());
  });

  it("checks a hidden app's approval again when it shows", async () => {
    const { rerender } = render(<Page visible={false} />);
    await openedView();
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
    expect(opens()).toBe(1);
    rerender(<Page visible />);
    await openedView();
    expect(opens()).toBe(2);
  });

  it("hands the shell what the app reported, as its own words for its own app", async () => {
    render(<Page />);
    await openedView();
    emit({
      viewId: viewIdOf(),
      kind: "app-notice",
      message: "Bank import stopped at row 40",
      detail: "Row 40 has no date.",
    });
    emit({ viewId: "another-view", kind: "app-notice", message: "Not this app" });
    expect(notices.appNotice).toHaveBeenCalledOnce();
    expect(notices.appNotice).toHaveBeenCalledWith({
      appRoot: "preorders",
      message: "Bank import stopped at row 40",
      detail: "Row 40 has no date.",
    });
    expect(notices.report).not.toHaveBeenCalled();
  });

  it("forwards a Collection open only from a visible app with no modal", async () => {
    const onOpenCollection = vi.fn();
    const { rerender } = render(<Page onOpenCollection={onOpenCollection} />);
    await openedView();
    // Only a page that can open a Collection beside the app asks main for the ability.
    expect(appView).toHaveBeenCalledWith(expect.objectContaining({ inEditorTab: true }));
    const request = {
      viewId: viewIdOf(),
      kind: "app-open-collection",
      datasetPath: "data/dataset.json",
      datasetId: "00000000-0000-4000-8000-000000000002",
      tableId: "00000000-0000-4000-8000-000000000001",
      history: true,
    } as const;
    emit(request);
    expect(onOpenCollection).toHaveBeenCalledExactlyOnceWith(request);
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      emit(request);
    } finally {
      modal.remove();
    }
    rerender(<Page onOpenCollection={onOpenCollection} visible={false} />);
    emit(request);
    expect(onOpenCollection).toHaveBeenCalledTimes(1);
    // A press in the app leaves its group unfocused. Main sends the request only while the app has focus.
    rerender(<Page onOpenCollection={onOpenCollection} focused={false} />);
    emit(request);
    expect(onOpenCollection).toHaveBeenCalledTimes(2);
  });

  it("leaves focus where it went if the tab lost focus before the app opened", async () => {
    const slow = deferred<AppViewResult>();
    appView.mockImplementationOnce(() => slow.promise);
    const view = render(<Page focused />);
    await waitFor(() => expect(opens()).toBe(1));
    view.rerender(<Page focused={false} />);
    await act(async () => slow.resolve(opened(appView.mock.calls[0]![0] as OpenRequest)));
    await openedView();
    expect(guest.focus).not.toHaveBeenCalled();
  });

  it("opens the app in the browser from the toolbar, and refuses an address off this device", async () => {
    const reportError = vi.fn();
    render(<Page reportError={reportError} />);
    await openedView();
    await userEvent.setup().click(screen.getByTestId("app-view-open-browser"));
    expect(publishOwnerApp).toHaveBeenCalledWith({
      action: "launchLocal",
      workspaceId: "ws-shop",
      publicationId,
    });
    expect(api.openExternalUrl).toHaveBeenCalledExactlyOnceWith({ url: "http://127.0.0.1:43123/" });
    publishOwnerApp.mockResolvedValueOnce({
      kind: "localLaunched",
      publicationId,
      url: "http://localhost:43123/",
    });
    await userEvent.setup().click(screen.getByTestId("app-view-open-browser"));
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(
        "dohc could not open this app in your browser.",
        expect.any(Error),
        expect.any(Function),
      ),
    );
    expect(api.openExternalUrl).toHaveBeenCalledOnce();
  });

  it("drops a browser open that answers after its tab closed or moved to another workspace", async () => {
    const reportError = vi.fn();
    let launch = deferred<OwnerAppPublicationResult>();
    publishOwnerApp.mockImplementation((request) =>
      request.action === "launchLocal" ? launch.promise : publication(request),
    );
    const view = render(<Page workspaceId="ws-old" reportError={reportError} />);
    await openedView();
    await userEvent.setup().click(screen.getByTestId("app-view-open-browser"));
    view.rerender(<Page workspaceId="ws-shop" reportError={reportError} />);
    await waitFor(() =>
      expect(appView).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", workspaceId: "ws-shop" }),
      ),
    );
    await act(async () => launch.reject(new Error("engine stopped")));
    await openedView();
    launch = deferred<OwnerAppPublicationResult>();
    await userEvent.setup().click(screen.getByTestId("app-view-open-browser"));
    view.unmount();
    await act(async () =>
      launch.resolve({ kind: "localLaunched", publicationId, url: "http://127.0.0.1:43123/" }),
    );
    expect(reportError).not.toHaveBeenCalled();
    expect(api.openExternalUrl).not.toHaveBeenCalled();
  });

  it("never paints a slow answer for another workspace's app", async () => {
    const slow = deferred<AppViewResult>();
    appView.mockImplementationOnce(() => slow.promise);
    const view = render(<Page workspaceId="ws-old" />);
    await waitFor(() => expect(opens()).toBe(1));
    const stale = appView.mock.calls[0]![0] as OpenRequest;
    view.rerender(<Page workspaceId="ws-shop" />);
    await waitFor(() =>
      expect(appView).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", workspaceId: "ws-shop" }),
      ),
    );
    await screen.findByTestId("app-view-webview");
    const fresh = webview().getAttribute("src");
    expect(appView).toHaveBeenCalledWith({
      action: "close",
      workspaceId: "ws-old",
      viewId: stale.viewId,
    });
    await act(async () =>
      slow.resolve({
        kind: "opened",
        viewId: stale.viewId,
        publicationId,
        url: "http://127.0.0.1:49999/",
        partition: "stale",
      }),
    );
    expect(webview().getAttribute("src")).toBe(fresh);
    expect(toolbar().getByText("Preorders")).toBeTruthy();
  });

  it("enables Back and Forward buttons from webview history state", async () => {
    guest.canGoBack.mockReturnValue(false);
    guest.canGoForward.mockReturnValue(false);
    render(<Page />);
    await openedView();
    const back = screen.getByTestId("app-view-back") as HTMLButtonElement;
    const forward = screen.getByTestId("app-view-forward") as HTMLButtonElement;
    expect(back.disabled).toBe(true);
    expect(forward.disabled).toBe(true);

    guest.canGoBack.mockReturnValue(true);
    fire("did-navigate");
    expect(back.disabled).toBe(false);
    await userEvent.setup().click(back);
    expect(guest.goBack).toHaveBeenCalledOnce();
  });

  describe("after Play Workshop Island", () => {
    const picture = () => screen.queryByTestId("island-arrival");
    beforeEach(() =>
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      ),
    );
    // The shell approves the app while its tab shows, then lets the tab open it.
    async function played() {
      const onArrivalShown = vi.fn();
      const view = render(<Page approving onArrivalShown={onArrivalShown} />);
      await waitFor(() => expect(onArrivalShown).toHaveBeenCalledOnce());
      expect(picture()!.getAttribute("aria-hidden")).toBe("true");
      expect(picture()!.className).toContain("pointer-events-none");
      view.rerender(<Page approving={false} onArrivalShown={onArrivalShown} />);
    }

    it("covers the tab with the island's opening scene until the island draws, then fades onto it", async () => {
      await played();
      await screen.findByTestId("app-view-webview");
      fire("did-frame-finish-load", { isMainFrame: true });
      // The bootstrap page's frame reports its blank first document before the app's.
      fire("did-frame-finish-load", { isMainFrame: false });
      expect(picture()!.className).not.toContain("dohc-island-leave");
      fire("did-frame-navigate", { isMainFrame: false, url: "about:srcdoc" });
      fire("did-frame-finish-load", { isMainFrame: false });
      // The island's frame has loaded, but its webview shows only once the whole page has.
      expect(picture()!.className).not.toContain("dohc-island-leave");
      fire("did-stop-loading");
      await waitFor(() => expect(picture()!.className).toContain("dohc-island-leave"));
      // jsdom has no AnimationEvent, so React listens for the prefixed name.
      fireEvent(picture()!, new Event("webkitAnimationEnd", { bubbles: true }));
      expect(picture()).toBeNull();
    });

    it("never covers a tab it did not open, or one opened after a review", async () => {
      render(<Page />);
      await openedView();
      expect(picture()).toBeNull();
      cleanup();
      approved = false;
      const user = userEvent.setup();
      render(<Page />);
      await user.click(await screen.findByRole("button", { name: "Review and open app" }));
      const approve = (await screen.findByRole("button", {
        name: "Approve and open",
      })) as HTMLButtonElement;
      await waitFor(() => expect(approve.disabled).toBe(false));
      await user.click(approve);
      await openedView();
      expect(picture()).toBeNull();
    });

    it("leaves at once for Review app", async () => {
      approved = false;
      await played();
      expect(await screen.findByRole("button", { name: "Review and open app" })).toBeTruthy();
      expect(picture()).toBeNull();
    });

    it("leaves at once when the app fails to open", async () => {
      await played();
      await openedView();
      fire("did-fail-load", {
        isMainFrame: true,
        errorCode: -102,
        errorDescription: "ERR_CONNECTION_REFUSED",
      });
      expect(within(screen.getByTestId("app-view-retry")).getByText(APP_OPEN_FAILED)).toBeTruthy();
      expect(picture()).toBeNull();
    });

    it("leaves at once when the app's session ends", async () => {
      await played();
      await openedView();
      emit({ viewId: viewIdOf(), kind: "session-ended" });
      expect(picture()).toBeNull();
    });

    it("leaves when the page loads and no app frame follows", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      try {
        await played();
        await openedView();
        expect(picture()).not.toBeNull();
        act(() => vi.advanceTimersByTime(ARRIVAL_ALONE_MS));
        expect(picture()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
