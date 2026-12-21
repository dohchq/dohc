// @vitest-environment jsdom
import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "../ipc/ownerAppPublicationContract";
import { deferred } from "../testing/deferred";
import {
  APP_CRASHED,
  APP_OPEN_FAILED,
  AppViewBody,
  LIVE_BUILD_FAILED,
  LIVE_CRASHED,
  useAppView,
  type AppOpenCollection,
} from "./AppView";
import { WidgetFrame } from "./canvas/WidgetSettings";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

type OpenRequest = {
  action: "open";
  workspaceId: string;
  appRoot: string;
  viewId: string;
  colorScheme: "light" | "dark";
  canvasPlacementId: string;
  visitor?: "signedOut" | "a" | "b";
  sessionDigest?: string;
};
type AppViewRequest =
  | OpenRequest
  | { action: "close"; workspaceId: string; viewId: string }
  | { action: "colorScheme"; workspaceId: string; colorScheme: "light" | "dark" };
type AppViewResult =
  | {
      kind: "opened";
      viewId: string;
      publicationId: string;
      url: string;
      partition: string;
      liveReload: boolean;
      visitors: boolean;
      temporary?: boolean;
    }
  | { kind: "temporary"; viewId: string; digest: string }
  | { kind: "unapproved"; viewId: string }
  | { kind: "liveReload"; viewId: string; on: boolean }
  | { kind: "closed"; viewId: string }
  | { kind: "colorScheme" };
type AppViewEvent =
  | { viewId: string; kind: "approval-ended" }
  | { viewId: string; kind: "session-ended" }
  | { viewId: string; kind: "download-blocked"; filename: string }
  | { viewId: string; kind: "external-link"; url: string }
  | { viewId: string; kind: "app-notice"; message: string; detail?: string }
  | { viewId: string; kind: "app-crashed"; message: string }
  | { viewId: string; kind: "app-visitor"; visitor: "signedOut" | "a" }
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
// Main offers live reload and visitors only to an owner's own app on Main.
let ownerTools = false;
const opened = (request: OpenRequest): Extract<AppViewResult, { kind: "opened" }> => ({
  kind: "opened",
  viewId: request.viewId,
  publicationId,
  url: `http://127.0.0.1:4310${++launches}/`,
  partition: `dohc-app-view-${request.viewId}`,
  liveReload: ownerTools,
  visitors: ownerTools,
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
  if (request.action === "checkLocal")
    return {
      kind: "localChecked",
      appRoot: request.appRoot,
      review: "unapproved",
      approval: null,
      ended: [],
      source: { sourceRevision: prepared.sourceRevision, sourcePaths: prepared.sourcePaths },
    };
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
  openExternalUrl: vi.fn(async () => undefined),
  appView,
  onAppViewEvent: vi.fn((listener: (event: AppViewEvent) => void) => {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }),
  publishOwnerApp,
};

// jsdom has no <webview>: it renders as an unknown element, so these stand in for Electron's methods.
const guest = {
  reload: vi.fn(),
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
  (appView.mock.calls.filter(([request]) => request.action === "open").at(-1)![0] as OpenRequest)
    .viewId;
const opens = () => appView.mock.calls.filter(([request]) => request.action === "open").length;
const toolbar = () => within(screen.getByTestId("app-view-host").querySelector("header")!);
// Keys typed in the app reach dohc as shortcuts main forwards.
function press(key: string, modifiers: { ctrlKey?: boolean } = {}) {
  emit({
    viewId: viewIdOf(),
    kind: "shortcut",
    key,
    code: key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...modifiers,
  });
}
// A blocked download offers to open the app in the browser.
async function openInBrowser() {
  emit({ viewId: viewIdOf(), kind: "download-blocked", filename: "receipt.pdf" });
  const notice = notices.report.mock.calls.at(-1)![0];
  expect(notice.action.label).toBe("Open in browser");
  await act(async () => notice.action.run());
}

const notices = { report: vi.fn(), clear: vi.fn(), appNotice: vi.fn() };
type HarnessProps = {
  canvasPlacementId?: string;
  approvals?: number;
  workspaceId?: string;
  siteRoot?: string;
  visible?: boolean;
  focused?: boolean;
  onOpenCollection?: (request: AppOpenCollection) => void;
  reportError?: (fallback: string, error: unknown, retry: (() => void) | null) => void;
};
function AppViewHost(props: HarnessProps) {
  const workspaceId = props.workspaceId ?? "ws-shop";
  const appRoot = props.siteRoot ?? "preorders";
  const view = useAppView({
    workspaceId,
    appRoot,
    versionId: "main",
    enabled: true,
    visible: props.visible ?? true,
    focused: props.focused ?? true,
    canvasPlacementId: props.canvasPlacementId ?? "orders",
    approvals: props.approvals ?? 0,
    holdFocus: false,
    notices,
    onOpenCollection: props.onOpenCollection,
    reportError: props.reportError,
  });
  return (
    <div data-testid="app-view-host">
      <header>
        <span>{appRoot === "preorders" ? "Preorders" : appRoot}</span>
        {view.state.status === "open" && view.state.liveReload ? (
          <button
            type="button"
            data-testid="app-view-live-reload"
            aria-pressed={view.liveReload}
            onClick={() => void view.toggleLiveReload()}
          />
        ) : null}
        {view.state.status === "open" && view.state.visitors ? (
          <div>
            <button type="button" data-testid="app-view-as">
              {view.visitor === "b"
                ? "Visitor B"
                : view.visitor === "a"
                  ? "Visitor A"
                  : view.visitor === "signedOut"
                    ? "Signed out"
                    : "Owner"}
            </button>
            <button
              type="button"
              data-testid="app-view-as-owner"
              onClick={() => view.viewAs(undefined)}
            >
              Owner
            </button>
            <button type="button" data-testid="app-view-as-b" onClick={() => view.viewAs("b")}>
              Visitor B (visitor-b@example.com)
            </button>
          </div>
        ) : null}
      </header>
      <AppViewBody view={view} onReview={() => undefined} />
    </div>
  );
}
function Page(props: HarnessProps) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId ?? "ws-shop"}>
      <AppViewHost {...props} />
    </WorkspaceSessionProvider>
  );
}

describe("an owner app in its Widget", () => {
  beforeEach(() => {
    approved = true;
    launches = 0;
    ownerTools = false;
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

  it.each(["canvas button", "widget menu"])(
    "keeps focus on the %s when the app finishes opening",
    async (target) => {
      const answer = deferred<AppViewResult>();
      appView.mockImplementationOnce(() => answer.promise);
      render(
        <WidgetFrame
          title="Orders"
          actions={[{ id: "publish", label: "Publish app", onSelect: vi.fn() }]}
        >
          <Page canvasPlacementId="orders" />
        </WidgetFrame>,
      );
      await waitFor(() => expect(opens()).toBe(1));
      const button = screen.getByRole("button", { name: "Widget settings" });
      if (target === "widget menu") await userEvent.setup().click(button);
      else button.focus();
      const active = document.activeElement;
      expect(active).not.toBe(document.body);
      await act(async () => answer.resolve(opened(appView.mock.calls[0]![0] as OpenRequest)));
      await openedView();
      expect(guest.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(active);
    },
  );

  it("shows dohc's paper while it checks, then loads the app in a guarded webview", async () => {
    const answer = deferred<AppViewResult>();
    appView.mockImplementationOnce(() => answer.promise);
    render(<Page />);
    expect(await screen.findByTestId("app-view-checking")).toBeTruthy();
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
      canvasPlacementId: "orders",
    });
    await act(async () => answer.resolve(opened(request)));
    const view = webview();
    expect(view.getAttribute("src")).toBe("http://127.0.0.1:43101/");
    expect(view.getAttribute("partition")).toBe(`dohc-app-view-${request.viewId}`);
    expect(view.className).toContain("bg-bg");
    expect(view.className).toContain("opacity-0");
    expect(screen.getByTestId("app-view-loading").className).toContain("dohc-reveal-if-slow");
    fire("did-stop-loading");
    expect(webview().className).not.toContain("opacity-0");
    expect(screen.queryByTestId("app-view-loading")).toBeNull();
    press("F5");
    expect(guest.reload).toHaveBeenCalledOnce();
    press("r", { ctrlKey: true });
    expect(guest.reload).toHaveBeenCalledTimes(2);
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
    press("F5");
    await openedView();
    expect(opens()).toBe(2);
    fire("render-process-gone", { details: { reason: "crashed", exitCode: 1 } });
    expect(notices.report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: APP_CRASHED }),
    );
    expect(within(screen.getByTestId("app-view-retry")).getByText(APP_CRASHED)).toBeTruthy();
  });

  it("says the app stopped, with its error, when the app shows nothing after an uncaught error", async () => {
    render(<Page />);
    await openedView();
    emit({ viewId: "another-view", kind: "app-crashed", message: "Error: elsewhere" });
    expect(screen.getByTestId("app-view-webview")).toBeTruthy();
    emit({ viewId: viewIdOf(), kind: "app-crashed", message: "TypeError: trips is undefined" });
    expect(within(screen.getByTestId("app-view-retry")).getByText(APP_CRASHED)).toBeTruthy();
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
    const notice = notices.report.mock.calls.at(-1)![0];
    // The app's own text is a plain detail: dohc never reads it as one of its own errors.
    expect(notice).toMatchObject({
      message: APP_CRASHED,
      details: [["App error", "TypeError: trips is undefined"]],
    });
    expect(notice.cause).toBeUndefined();
    await userEvent
      .setup()
      .click(
        within(screen.getByTestId("app-view-retry")).getByRole("button", { name: "Try again" }),
      );
    await openedView();
    expect(opens()).toBe(2);
  });

  it("opens the app again when a fix for its crash is approved, and only then", async () => {
    const view = render(<Page approvals={0} />);
    await openedView();
    // An approval made while the app runs is not one of a fix for a later crash.
    view.rerender(<Page approvals={1} />);
    emit({ viewId: viewIdOf(), kind: "app-crashed", message: "TypeError: trips is undefined" });
    expect(within(screen.getByTestId("app-view-retry")).getByText(APP_CRASHED)).toBeTruthy();
    expect(opens()).toBe(1);
    view.rerender(<Page approvals={2} />);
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
      await screen.findByText("Access ended. Choose what this app can use to open it again."),
    ).toBeTruthy();
    expect(opens()).toBe(2);
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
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
      await screen.findByText("Access ended. Choose what this app can use to open it again."),
    ).toBeTruthy();
  });

  it("rechecks a passive session offer when storage or approval changes", async () => {
    appView.mockImplementationOnce(async (request) => ({
      kind: "temporary",
      viewId: (request as OpenRequest).viewId,
      digest: "d".repeat(64),
    }));
    const { rerender } = render(<Page />);
    await screen.findByText("Open for this session");
    rerender(<Page approvals={1} />);
    await openedView();
    expect(appView.mock.calls.at(-1)?.[0]).not.toHaveProperty("sessionDigest");
  });

  it.each(["failed", "opened"])(
    "discards a %s temporary launch after leaving the canvas",
    async (outcome) => {
      approved = false;
      const answer = deferred<AppViewResult>();
      appView
        .mockImplementationOnce(async (request) => ({
          kind: "temporary",
          viewId: (request as OpenRequest).viewId,
          digest: "d".repeat(64),
        }))
        .mockImplementationOnce(() => answer.promise);
      const { rerender } = render(<Page />);
      await userEvent.setup().click(await screen.findByRole("button", { name: "Open app" }));
      const request = appView.mock.calls.at(-1)![0] as OpenRequest;
      expect(request.sessionDigest).toBe("d".repeat(64));
      rerender(<Page visible={false} />);
      await act(async () => {
        if (outcome === "failed") answer.reject(Error("Old launch failed"));
        else answer.resolve({ ...opened(request), temporary: true });
      });
      expect(notices.report).not.toHaveBeenCalled();
      expect(screen.queryByTestId("app-view-webview")).toBeNull();
      expect(opens()).toBe(3);
    },
  );

  it("uses an inspected page only for the explicit click and forgets it on retirement", async () => {
    const digest = "d".repeat(64);
    approved = false;
    appView.mockImplementationOnce(async (request) => ({
      kind: "temporary",
      viewId: (request as OpenRequest).viewId,
      digest,
    }));
    appView.mockImplementationOnce(async (request) => ({
      ...opened(request as OpenRequest),
      temporary: true,
    }));
    render(<Page />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open app" }));
    await openedView();
    emit({ viewId: viewIdOf(), kind: "download-blocked", filename: "test.txt" });
    expect(notices.report.mock.calls.at(-1)?.[0].action).toBeUndefined();
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    await screen.findByText("Choose what this app can use before it opens.");
    const requests = appView.mock.calls
      .map(([request]) => request)
      .filter((request) => request.action === "open");
    expect(requests.map((request) => request.sessionDigest)).toEqual([
      undefined,
      digest,
      undefined,
    ]);
    expect(screen.queryByTestId("app-view-webview")).toBeNull();
  });

  it("opens a newer approved revision without review when the old approval ends", async () => {
    render(<Page />);
    await openedView();
    emit({ viewId: viewIdOf(), kind: "approval-ended" });
    await waitFor(() => expect(opens()).toBe(2));
    await openedView();
    expect(webview().getAttribute("src")).toBe("http://127.0.0.1:43102/");
    expect(
      screen.queryByText("Access ended. Choose what this app can use to open it again."),
    ).toBeNull();
  });

  it("forwards a Collection open only from a visible app with no modal", async () => {
    const onOpenCollection = vi.fn();
    const { rerender } = render(<Page onOpenCollection={onOpenCollection} />);
    await openedView();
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

  it("opens the app in the browser from a blocked download, and refuses an address off this device", async () => {
    const reportError = vi.fn();
    render(<Page reportError={reportError} />);
    await openedView();
    await openInBrowser();
    expect(publishOwnerApp).toHaveBeenCalledWith({
      action: "launchLocal",
      workspaceId: "ws-shop",
      publicationId,
    });
    await waitFor(() =>
      expect(api.openExternalUrl).toHaveBeenCalledExactlyOnceWith({
        url: "http://127.0.0.1:43123/",
      }),
    );
    publishOwnerApp.mockResolvedValueOnce({
      kind: "localLaunched",
      publicationId,
      url: "http://localhost:43123/",
    });
    await openInBrowser();
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(
        "dohc could not open this app in your browser.",
        expect.any(Error),
        expect.any(Function),
      ),
    );
    expect(api.openExternalUrl).toHaveBeenCalledOnce();
  });

  it("drops a browser open that answers after its Widget closed or moved to another workspace", async () => {
    const reportError = vi.fn();
    let launch = deferred<OwnerAppPublicationResult>();
    publishOwnerApp.mockImplementation((request) =>
      request.action === "launchLocal" ? launch.promise : publication(request),
    );
    const view = render(<Page workspaceId="ws-old" reportError={reportError} />);
    await openedView();
    await openInBrowser();
    view.rerender(<Page workspaceId="ws-shop" reportError={reportError} />);
    await waitFor(() =>
      expect(appView).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", workspaceId: "ws-shop" }),
      ),
    );
    await act(async () => launch.reject(new Error("engine stopped")));
    await openedView();
    launch = deferred<OwnerAppPublicationResult>();
    await openInBrowser();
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
        liveReload: false,
        visitors: false,
      }),
    );
    expect(webview().getAttribute("src")).toBe(fresh);
    expect(toolbar().getByText("Preorders")).toBeTruthy();
  });

  it("turns live reload on where main offers it and shows why a save didn't run", async () => {
    const { unmount } = render(<Page />);
    await openedView();
    expect(screen.queryByTestId("app-view-live-reload")).toBeNull();
    unmount();
    appView.mockClear();
    ownerTools = true;
    render(<Page />);
    const toggle = await screen.findByTestId("app-view-live-reload");
    const user = userEvent.setup();
    const viewId = viewIdOf();
    appView.mockImplementationOnce(async () => {
      emit({ viewId, kind: "live-needs-review" } as never);
      return { kind: "colorScheme" };
    });
    await user.click(toggle);
    expect(appView).toHaveBeenLastCalledWith({
      action: "liveReload",
      workspaceId: "ws-shop",
      viewId,
      on: true,
    });
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByTestId("app-view-live-issue")).toBeTruthy();
    emit({ viewId, kind: "live-error", message: 'main.tsx:3:1: Expected ";"' } as never);
    expect(screen.getByTestId("app-view-live-issue").textContent).toBe(
      `${LIVE_BUILD_FAILED}main.tsx:3:1: Expected ";"`,
    );
    emit({ viewId, kind: "live-reloaded" } as never);
    expect(screen.queryByTestId("app-view-live-issue")).toBeNull();
    // A save that crashes the app keeps it open, so the next save can bring it back.
    emit({ viewId, kind: "app-crashed", message: "TypeError: trips is undefined" });
    expect(screen.getByTestId("app-view-live-issue").textContent).toBe(
      `${LIVE_CRASHED}TypeError: trips is undefined`,
    );
    expect(screen.getByTestId("app-view-webview")).toBeTruthy();
    expect(notices.report).not.toHaveBeenCalled();
    emit({ viewId, kind: "live-reloaded" } as never);
    expect(screen.queryByTestId("app-view-live-issue")).toBeNull();
    emit({ viewId, kind: "live-needs-review" } as never);
    expect(
      within(screen.getByTestId("app-view-live-issue")).getByRole("button", { name: "App access" }),
    ).toBeTruthy();
    appView.mockResolvedValueOnce({ kind: "liveReload", viewId, on: true });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("app-view-live-issue")).toBeTruthy();
    await user.click(toggle);
    expect(appView).toHaveBeenLastCalledWith(expect.objectContaining({ on: false }));
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("false"));
    expect(screen.queryByTestId("app-view-live-issue")).toBeNull();
  });

  it("opens the app again as the visitor the owner picks, or the one the app signs in as", async () => {
    const { unmount } = render(<Page />);
    await openedView();
    expect(screen.queryByTestId("app-view-as")).toBeNull();
    unmount();
    appView.mockClear();
    ownerTools = true;
    render(<Page />);
    const user = userEvent.setup();
    const lastOpen = () =>
      appView.mock.calls.filter(([request]) => request.action === "open").at(-1)![0];
    await user.click(await screen.findByTestId("app-view-as"));
    expect(screen.getByTestId("app-view-as-b").textContent).toContain("visitor-b@example.com");
    await user.click(screen.getByTestId("app-view-as-b"));
    await waitFor(() => expect(lastOpen()).toMatchObject({ visitor: "b" }));
    await waitFor(() =>
      expect(screen.getByTestId("app-view-as").textContent).toContain("Visitor B"),
    );
    // The app's own sign-out opens it again signed out.
    emit({ viewId: viewIdOf(), kind: "app-visitor", visitor: "signedOut" });
    await waitFor(() => expect(lastOpen()).toMatchObject({ visitor: "signedOut" }));
    await user.click(await screen.findByTestId("app-view-as"));
    await user.click(screen.getByTestId("app-view-as-owner"));
    await waitFor(() => expect(opens()).toBe(4));
    expect(lastOpen()).not.toHaveProperty("visitor");
  });
});
