// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../settings/userSettings";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { requestFileComment } from "./workbench/fileComments";
import {
  DesktopWorkspaceShell,
  STORED_STATE,
  WORKSPACE,
  makeBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";
import type { ChatsView } from "./workbench/ChatsView";
import { siteTabPath } from "./workbench/workbenchState";

type ChatsViewProps = ComponentProps<typeof ChatsView>;

vi.mock("./workbench/ChatsView", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workbench/ChatsView")>();
  return {
    ...actual,
    ChatsView: (props: ChatsViewProps) => {
      const text = props.initialDrafts?.composer ?? "";
      return (
        <div
          data-testid={props.sidePane ? "mock-side-pane-chat" : "mock-tab-chat"}
          data-tab-path={props.editorTabPath ?? ""}
          data-variant={props.variant ?? "panel"}
          data-has-open-in-tab={props.onOpenInTab ? "yes" : "no"}
          data-current-ref={props.currentTabReference?.path ?? ""}
          data-open-in-setting={props.userSettings?.chats.openIn ?? ""}
        >
          <input
            aria-label={props.sidePane ? "Side pane chat draft" : "Tab chat draft"}
            value={text}
            onChange={(event) =>
              props.onDraftsChange?.({
                ...(props.initialDrafts ?? {
                  composer: "",
                  newThreadBody: "",
                  replyTarget: null,
                  resolveTargetMessageId: null,
                  poll: null,
                  newThreadPoll: null,
                }),
                composer: event.target.value,
              })
            }
          />
        </div>
      );
    },
  };
});

function renderWithSettings(bridge: ReturnType<typeof makeBridge>, settings: DesktopUserSettings) {
  vi.stubGlobal("dohcDesktop", bridge);
  return render(
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        userSettings={{ source: "stored", settings }}
        onSwitchWorkspace={() => {}}
      />
    </>,
  );
}

function makeChatBridge(state = STORED_STATE) {
  const bridge = makeBridge(Promise.resolve(state));
  bridge.listChatUnread = vi.fn(async () => ({
    chats: [
      {
        channelId: "ch-trip",
        kind: "channel" as const,
        title: "Trip",
        unreadCount: 2,
        activeRun: false,
      },
    ],
  }));
  return bridge;
}

it("routes sidebar primary clicks by chats.openIn while middle-click always opens a tab", async () => {
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: ["a.md", "b.md"], activeTab: "a.md", size: 1 }],
  });
  renderWithSettings(bridge, {
    ...DEFAULT_USER_SETTINGS,
    chats: { openIn: "side-pane" },
  });
  const user = userEvent.setup();
  const sidePanel = await screen.findByTestId("side-panel");
  const tripRow = await within(sidePanel).findByTestId("explorer-chat-row");

  // Primary click opens the conversation in the right side pane with currentTabReference.
  await user.click(tripRow);
  const sidePaneChat = await screen.findByTestId("mock-side-pane-chat");
  expect(sidePaneChat.getAttribute("data-tab-path")).toBe("tab://chats/channel/ch-trip");
  expect(sidePaneChat.getAttribute("data-variant")).toBe("panel");
  expect(sidePaneChat.getAttribute("data-has-open-in-tab")).toBe("no");
  expect(sidePaneChat.getAttribute("data-current-ref")).toBe("a.md");
  expect(screen.queryByTestId("mock-tab-chat")).toBeNull();

  // Middle-clicking the sidebar row promotes it to an editor tab with strictly one live host.
  fireEvent.mouseDown(tripRow, { button: 1 });
  fireEvent(tripRow, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
  const tabChat = await screen.findByTestId("mock-tab-chat");
  expect(tabChat.getAttribute("data-tab-path")).toBe("tab://chats/channel/ch-trip");
  expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();
});

it("preserves unsent drafts with one live host across tab <-> side-pane handoffs", async () => {
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: ["notes.md", "b.md"], activeTab: "notes.md", size: 1 }],
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  const user = userEvent.setup();
  const sidePanel = await screen.findByTestId("side-panel");
  const tripRow = await within(sidePanel).findByTestId("explorer-chat-row");

  // Default chats.openIn ("tab") opens an editor tab; type an unsent draft.
  await user.click(tripRow);
  const tabInput = await screen.findByLabelText("Tab chat draft");
  fireEvent.change(tabInput, { target: { value: "Book flights tomorrow" } });
  expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();

  // Context menu -> Open beside closes the tab and moves the live host to AboutRail with the draft.
  fireEvent.contextMenu(tripRow);
  await user.click(await screen.findByRole("menuitem", { name: "Open beside" }));
  const sideInput = (await screen.findByLabelText("Side pane chat draft")) as HTMLInputElement;
  expect(sideInput.value).toBe("Book flights tomorrow");
  expect(screen.queryByTestId("mock-tab-chat")).toBeNull();

  // Edit the draft in the side pane, then promote back to a tab via the rail header control.
  fireEvent.change(sideInput, { target: { value: "Book flights tomorrow at 9" } });
  await user.click(screen.getByRole("button", { name: "Open in tab" }));
  const restoredTabInput = (await screen.findByLabelText("Tab chat draft")) as HTMLInputElement;
  expect(restoredTabInput.value).toBe("Book flights tomorrow at 9");
  expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();
});

it("opens an owner app's source entry file beside the app in a split group", async () => {
  const appTab = siteTabPath("apps/trip");
  const bridge = makeBridge(
    Promise.resolve({
      ...STORED_STATE,
      aboutVisible: false,
      editorGroups: [{ id: "primary", tabs: [appTab], activeTab: appTab, size: 1 }],
    }),
  );
  const site: SitePackageInfo = {
    root: "apps/trip",
    title: "Trip App",
    kind: "static",
    confidence: "high",
    entryPath: "apps/trip/index.html",
    configPath: null,
    packagePath: null,
    packageManager: null,
    scripts: {},
    configuredScripts: {},
    configuredPreviewMode: null,
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: ["apps/trip/index.html"],
    shareManifest: {
      ok: true,
      manifest: { entryPath: "apps/trip/index.html", assets: [] },
    },
    diagnostics: [],
    authority: { kind: "workspace" },
  };
  const originalListFiles = bridge.listWorkspaceFiles.getMockImplementation()!;
  bridge.listWorkspaceFiles.mockImplementation(async (input) => {
    const res = await originalListFiles(input);
    return {
      ...res,
      files: [...res.files, { path: "apps/trip/index.html", kind: "file" as const }],
    };
  });
  bridge.listSites = vi.fn(async () => ({ sites: [site] }));
  Object.assign(bridge, {
    getSitePackage: vi.fn(async () => site),
    startSitePreview: vi.fn(async () => ({
      workspaceId: WORKSPACE.workspaceId,
      siteRoot: "apps/trip",
      mode: "static" as const,
      url: "http://127.0.0.1:41234/",
      generation: 1,
      logs: [],
    })),
    stopSitePreview: vi.fn(async () => undefined),
    onSitePreviewReplaced: vi.fn(() => () => undefined),
    getSitePreviewLogs: vi.fn(async () => ({ logs: [] })),
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  const user = userEvent.setup();

  const openBeside = await screen.findByTestId("site-preview-open-source-beside");
  await user.click(openBeside);

  await waitFor(() => {
    const rightGroup = screen.getByRole("region", { name: "Editor group 2" });
    expect(within(rightGroup).getByText("index.html")).toBeTruthy();
  });
});

it("switches a side-pane conversation to About when an inline Markdown comment is requested", async () => {
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: ["a.md"], activeTab: "a.md", size: 1 }],
  });
  renderWithSettings(bridge, {
    ...DEFAULT_USER_SETTINGS,
    chats: { openIn: "side-pane" },
  });
  const user = userEvent.setup();
  const sidePanel = await screen.findByTestId("side-panel");
  await user.click(await within(sidePanel).findByTestId("explorer-chat-row"));
  expect(await screen.findByTestId("mock-side-pane-chat")).toBeTruthy();

  requestFileComment(WORKSPACE.workspaceId, "a.md", {
    kind: "comment",
    quote: "hello",
  });

  await waitFor(() => {
    expect(screen.getByRole("radio", { name: "About", checked: true })).toBeTruthy();
    expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();
  });

  // Closing About and opening a side-pane conversation afterward must show Conversation, not replay the old comment request.
  await user.click(screen.getByTestId("titlebar-about-sidebar"));
  await waitFor(() => expect(screen.queryByRole("radio", { name: "About" })).toBeNull());
  await user.click(within(sidePanel).getByTestId("explorer-chat-row"));
  expect(await screen.findByTestId("mock-side-pane-chat")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
});

it("updates a mounted side-pane conversation when userSettings change", async () => {
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: ["a.md"], activeTab: "a.md", size: 1 }],
  });
  const initialSettings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    chats: { openIn: "side-pane" },
  };
  const view = renderWithSettings(bridge, initialSettings);
  const user = userEvent.setup();
  const sidePanel = await screen.findByTestId("side-panel");
  await user.click(await within(sidePanel).findByTestId("explorer-chat-row"));
  const mounted = await screen.findByTestId("mock-side-pane-chat");
  expect(mounted.getAttribute("data-open-in-setting")).toBe("side-pane");

  const updatedSettings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    chats: { openIn: "tab" },
  };
  view.rerender(
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        userSettings={{ source: "stored", settings: updatedSettings }}
        onSwitchWorkspace={() => {}}
      />
    </>,
  );

  await waitFor(() =>
    expect(screen.getByTestId("mock-side-pane-chat").getAttribute("data-open-in-setting")).toBe(
      "tab",
    ),
  );
});

it("surfaces Copy share link in the desktop shell for a published capability app", async () => {
  const appTab = siteTabPath("apps/trip");
  const bridge = makeBridge(
    Promise.resolve({
      ...STORED_STATE,
      aboutVisible: false,
      editorGroups: [{ id: "primary", tabs: [appTab], activeTab: appTab, size: 1 }],
    }),
  );
  bridge.cloudStatus = vi.fn(async () => ({
    connected: true,
    settled: true,
    email: "ice@example.com",
    sessionKey: "session-ice",
    workspaceServerUrl: "https://relay.example.com",
    workspaceSynced: true,
    workspaceSyncConnected: true,
  })) as never;
  const site: SitePackageInfo = {
    root: "apps/trip",
    title: "Trip App",
    kind: "static",
    confidence: "high",
    entryPath: "apps/trip/index.html",
    configPath: "apps/trip/dohc-app.json",
    packagePath: null,
    packageManager: null,
    scripts: {},
    configuredScripts: {},
    configuredPreviewMode: null,
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: ["apps/trip/index.html", "apps/trip/app.publish.json"],
    shareManifest: {
      ok: true,
      manifest: { entryPath: "apps/trip/index.html", assets: [] },
    },
    diagnostics: [],
    authority: { kind: "workspace" },
    declaredCollections: { datasetPaths: [], collectionPaths: ["expenses"] },
  };
  let linkActive = true;
  const appListeners = new Set<(event: { workspaceId: string }) => void>();
  const originalListFiles = bridge.listWorkspaceFiles.getMockImplementation()!;
  bridge.listWorkspaceFiles.mockImplementation(async (input) => {
    const res = await originalListFiles(input);
    return {
      ...res,
      files: [...res.files, { path: "apps/trip/index.html", kind: "file" as const }],
    };
  });
  bridge.listSites = vi.fn(async () => ({ sites: [site] }));
  Object.assign(bridge, {
    getSitePackage: vi.fn(async () => site),
    onLocalAppsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
      appListeners.add(listener);
      return () => {
        appListeners.delete(listener);
      };
    }),
    onSitePreviewReplaced: vi.fn(() => () => undefined),
    stopSitePreview: vi.fn(async () => undefined),
    getSitePreviewLogs: vi.fn(async () => ({ logs: [] })),
    publishOwnerApp: vi.fn(async (req: { action: string }) => {
      if (req.action === "listLocal") {
        return {
          kind: "localListed",
          publications: [
            {
              publicationId: "local-1",
              appRoot: "apps/trip",
              approved: true,
              sourceRevision: "rev-1",
              approvedAtMs: 1,
            },
          ],
          history: [],
        };
      }
      if (req.action === "checkLocal") {
        return { kind: "localChecked", appRoot: "apps/trip", sourceRevision: "rev-1" };
      }
      if (req.action === "listStaged") {
        return { kind: "stagedListed", stages: [] };
      }
      if (req.action === "list") {
        return {
          kind: "listed",
          publications: [
            {
              publicationId: "a".repeat(64),
              appRoot: "apps/trip",
              movedToRoot: null,
              successorPublicationId: null,
              manifestUnavailable: false,
              active: linkActive,
              linkCurrent: linkActive,
              operatorTakedown: false,
              audience: "link",
              shareId: "share-1",
              grantId: "grant-1",
              sourceRevision: "rev-1",
            },
          ],
          nextCursor: null,
        };
      }
      return { kind: "listUnavailable" };
    }),
    listRelayShareLinks: vi.fn(async () => ({
      links: [
        {
          shareId: "share-1",
          grantId: "grant-1",
          status: linkActive ? "active" : "revoked",
          revokedAtMs: linkActive ? null : 123,
          access: "view",
          url: "https://share.dohc.app/s/trip",
          selector: { paths: ["apps/trip"], versionId: null },
        },
      ],
      nextCursor: null,
    })),
    appView: vi.fn(async (req: { action: string; viewId?: string }) =>
      req.action === "open"
        ? {
            kind: "opened",
            viewId: req.viewId ?? "view-1",
            url: "http://127.0.0.1:41235/",
            partition: "persist:app-test",
            publicationId: "local-1",
          }
        : { kind: "closed" },
    ),
    onAppViewEvent: vi.fn(() => () => undefined),
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);

  const copyLink = await screen.findByTestId("site-preview-copy-share-link");
  expect(copyLink).toBeTruthy();
  expect(screen.queryByTestId("app-view-share")).toBeNull();

  // An unfocused split-pane app reloads Copy share link after an app-change invalidation.
  const user = userEvent.setup();
  await user.click(screen.getByTestId("site-preview-open-source-beside"));
  await waitFor(() => expect(screen.getByRole("region", { name: "Editor group 2" })).toBeTruthy());
  act(() => {
    for (const listener of appListeners) listener({ workspaceId: WORKSPACE.workspaceId });
  });
  await waitFor(() => expect(screen.getByTestId("site-preview-copy-share-link")).toBeTruthy());

  // Invalidating cached share URLs when link state changes removes Copy share link and restores Share.
  linkActive = false;
  act(() => {
    for (const listener of appListeners) listener({ workspaceId: WORKSPACE.workspaceId });
  });
  await waitFor(() => {
    expect(screen.queryByTestId("site-preview-copy-share-link")).toBeNull();
    expect(screen.getByTestId("app-view-share")).toBeTruthy();
  });
});

it("reports share-URL lookup failures with Try again without blocking another visible split app", async () => {
  const tripTab = siteTabPath("apps/trip");
  const budgetTab = siteTabPath("apps/budget");
  const bridge = makeBridge(
    Promise.resolve({
      ...STORED_STATE,
      aboutVisible: false,
      activeEditorGroup: "left",
      editorGroups: [
        { id: "left", tabs: [tripTab], activeTab: tripTab, size: 0.5 },
        { id: "right", tabs: [budgetTab], activeTab: budgetTab, size: 0.5 },
      ],
    }),
  );
  bridge.cloudStatus = vi.fn(async () => ({
    connected: true,
    settled: true,
    email: "ice@example.com",
    sessionKey: "session-ice",
    workspaceServerUrl: "https://relay.example.com",
    workspaceSynced: true,
    workspaceSyncConnected: true,
  })) as never;
  const makeCapSite = (root: string, title: string): SitePackageInfo => ({
    root,
    title,
    kind: "static",
    confidence: "high",
    entryPath: `${root}/index.html`,
    configPath: `${root}/dohc-app.json`,
    packagePath: null,
    packageManager: null,
    scripts: {},
    configuredScripts: {},
    configuredPreviewMode: null,
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: [`${root}/index.html`, `${root}/app.publish.json`],
    shareManifest: {
      ok: true,
      manifest: { entryPath: `${root}/index.html`, assets: [] },
    },
    diagnostics: [],
    authority: { kind: "workspace" },
    declaredCollections: { datasetPaths: [], collectionPaths: ["expenses"] },
  });
  const tripSite = makeCapSite("apps/trip", "Trip App");
  const budgetSite = makeCapSite("apps/budget", "Budget App");
  let tripAttempts = 0;
  bridge.listSites = vi.fn(async () => ({ sites: [tripSite, budgetSite] }));
  Object.assign(bridge, {
    getSitePackage: vi.fn(async ({ path }: { path: string }) =>
      path === "apps/budget" ? budgetSite : tripSite,
    ),
    onLocalAppsChanged: vi.fn(() => () => undefined),
    onSitePreviewReplaced: vi.fn(() => () => undefined),
    stopSitePreview: vi.fn(async () => undefined),
    getSitePreviewLogs: vi.fn(async () => ({ logs: [] })),
    publishOwnerApp: vi.fn(async (req: { action: string; appRoot?: string }) => {
      if (req.action === "listLocal") {
        return {
          kind: "localListed",
          publications: [
            {
              publicationId: `local-${req.appRoot}`,
              appRoot: req.appRoot ?? "apps/trip",
              approved: true,
              sourceRevision: "rev-1",
              approvedAtMs: 1,
            },
          ],
          history: [],
        };
      }
      if (req.action === "checkLocal") {
        return {
          kind: "localChecked",
          appRoot: req.appRoot ?? "apps/trip",
          sourceRevision: "rev-1",
        };
      }
      if (req.action === "listStaged") {
        return { kind: "stagedListed", stages: [] };
      }
      if (req.action === "list") {
        if (req.appRoot === "apps/trip") {
          tripAttempts += 1;
          if (tripAttempts === 1) throw new Error("Temporary relay outage");
          return {
            kind: "listed",
            publications: [
              {
                publicationId: "a".repeat(64),
                appRoot: "apps/trip",
                movedToRoot: null,
                successorPublicationId: null,
                manifestUnavailable: false,
                active: true,
                linkCurrent: true,
                operatorTakedown: false,
                audience: "link",
                shareId: "share-trip",
                grantId: "grant-trip",
                sourceRevision: "rev-1",
              },
            ],
            nextCursor: null,
          };
        }
        return {
          kind: "listed",
          publications: [
            {
              publicationId: "b".repeat(64),
              appRoot: "apps/budget",
              movedToRoot: null,
              successorPublicationId: null,
              manifestUnavailable: false,
              active: true,
              linkCurrent: true,
              operatorTakedown: false,
              audience: "link",
              shareId: "share-budget",
              grantId: "grant-budget",
              sourceRevision: "rev-1",
            },
          ],
          nextCursor: null,
        };
      }
      return { kind: "listUnavailable" };
    }),
    listRelayShareLinks: vi.fn(async () => ({
      links: [
        {
          shareId: "share-trip",
          grantId: "grant-trip",
          status: "active",
          revokedAtMs: null,
          access: "view",
          url: "https://share.dohc.app/s/trip",
          selector: { paths: ["apps/trip"], versionId: null },
        },
        {
          shareId: "share-budget",
          grantId: "grant-budget",
          status: "active",
          revokedAtMs: null,
          access: "view",
          url: "https://share.dohc.app/s/budget",
          selector: { paths: ["apps/budget"], versionId: null },
        },
      ],
      nextCursor: null,
    })),
    appView: vi.fn(async (req: { action: string; viewId?: string }) =>
      req.action === "open"
        ? {
            kind: "opened",
            viewId: req.viewId ?? "view-1",
            url: "http://127.0.0.1:41235/",
            partition: "persist:app-test",
            publicationId: "local-1",
          }
        : { kind: "closed" },
    ),
    onAppViewEvent: vi.fn(() => () => undefined),
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);

  // Budget still resolves its Copy share link even while Trip's lookup failed and surfaced a notice.
  await waitFor(() =>
    expect(screen.getAllByTestId("site-preview-copy-share-link")).toHaveLength(1),
  );
  const errorToast = await screen.findByTestId("workspace-shell-error");
  expect(errorToast.textContent).toContain("dohc could not check this app's share link.");
  expect(tripAttempts).toBe(1);

  const user = userEvent.setup();
  await user.click(within(errorToast).getByTestId("workspace-shell-error-retry"));
  await waitFor(() =>
    expect(screen.getAllByTestId("site-preview-copy-share-link")).toHaveLength(2),
  );
  expect(tripAttempts).toBe(2);
  expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
});
