// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    sourceFiles: ["apps/trip/index.html"],
    shareManifest: {
      ok: true,
      manifest: { entryPath: "apps/trip/index.html", assets: [] },
    },
    diagnostics: [],
    authority: { kind: "workspace" },
    declaredCollections: { datasetPaths: [], collectionPaths: ["expenses"] },
  };
  bridge.listSites = vi.fn(async () => ({ sites: [site] }));
  Object.assign(bridge, {
    getSitePackage: vi.fn(async () => site),
    onLocalAppsChanged: vi.fn(() => () => undefined),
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
              active: true,
              linkCurrent: true,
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
          status: "active",
          revokedAtMs: null,
          access: "view",
          url: "https://share.dohc.app/s/trip",
          selector: { paths: ["apps/trip"], versionId: null },
        },
      ],
      nextCursor: null,
    })),
    openAppView: vi.fn(async () => ({
      status: "approved",
      publicationId: "local-1",
      url: "http://127.0.0.1:41235/",
    })),
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);

  const copyLink = await screen.findByTestId("site-preview-copy-share-link");
  expect(copyLink).toBeTruthy();
  expect(screen.queryByTestId("app-view-share")).toBeNull();
});
