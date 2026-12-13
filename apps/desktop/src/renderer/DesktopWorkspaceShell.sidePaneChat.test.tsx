// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../settings/userSettings";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import {
  DesktopWorkspaceShell,
  STORED_STATE,
  WORKSPACE,
  makeBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";
import { LazyTransactionalCollection } from "./shell/lazyViews";
import type { ChatsView } from "./workbench/ChatsView";
import { siteTabPath, transactionalCollectionTabPath } from "./workbench/workbenchState";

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
          data-current-ref={
            props.currentTabReference &&
            ("path" in props.currentTabReference
              ? props.currentTabReference.path
              : JSON.stringify(props.currentTabReference.target))
          }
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

it("opens General beside the first record without first visiting All chats", async () => {
  const bridge = makeBridge(Promise.resolve(STORED_STATE));
  let created = false;
  bridge.listChatChannels.mockImplementation(async () => {
    created = true;
    return { channels: [], fileThreads: [] };
  });
  bridge.listChatUnread.mockImplementation(async () => ({
    chats: created
      ? [{ channelId: "general", kind: "channel", title: "General", unreadCount: 0 }]
      : [],
  }));
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  const user = userEvent.setup();
  await waitFor(() => expect(bridge.listChatUnread).toHaveBeenCalled());
  expect(created).toBe(false);
  await user.click(await screen.findByTestId("activity-chat-list"));
  const group = await within(screen.getByTestId("side-panel")).findByText("General");
  fireEvent.contextMenu(group);
  await user.click(await screen.findByRole("menuitem", { name: "Open beside" }));
  expect(await screen.findByLabelText("Side pane chat draft")).not.toBeNull();
  expect(bridge.listChatChannels).toHaveBeenCalledWith({
    workspaceId: WORKSPACE.workspaceId,
    localOnly: true,
  });
});

it("preserves unsent drafts with one live host across tab <-> side-pane handoffs", async () => {
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: ["notes.md", "b.md"], activeTab: "notes.md", size: 1 }],
  });
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  const user = userEvent.setup();
  await user.click(await screen.findByTestId("activity-chat-list"));
  const sidePanel = await screen.findByTestId("side-panel");
  const tripRow = await within(sidePanel).findByTestId("explorer-chat-row");

  // Default chats.openIn ("tab") opens a full center tab; type an unsent draft.
  await user.click(tripRow);
  const tabInput = (await screen.findByLabelText("Tab chat draft")) as HTMLInputElement;
  fireEvent.change(tabInput, { target: { value: "Book flights tomorrow" } });
  expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();

  // Move to the right side pane via context menu -> Open beside while keeping the draft.
  fireEvent.contextMenu(tripRow);
  await user.click(await screen.findByRole("menuitem", { name: "Open beside" }));
  const sideInput = (await screen.findByLabelText("Side pane chat draft")) as HTMLInputElement;
  expect(sideInput.value).toBe("Book flights tomorrow");
  expect(screen.queryByTestId("mock-tab-chat")).toBeNull();

  // Edit the draft in the side pane, then promote back to an editor tab via the rail header control.
  fireEvent.change(sideInput, { target: { value: "Book flights tomorrow at 9" } });
  await user.click(screen.getByRole("button", { name: "Open in tab" }));
  const restoredTabInput = (await screen.findByLabelText("Tab chat draft")) as HTMLInputElement;
  expect(restoredTabInput.value).toBe("Book flights tomorrow at 9");
  expect(screen.queryByTestId("mock-side-pane-chat")).toBeNull();
});

it("keeps the open record visible and available to the conversation beside it", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const datasetPath = "Club/dataset.json",
    tableId = id(2);
  await LazyTransactionalCollection.preload();
  const tab = transactionalCollectionTabPath(datasetPath, tableId);
  const bridge = makeChatBridge({
    ...STORED_STATE,
    aboutVisible: false,
    editorGroups: [{ id: "primary", tabs: [tab], activeTab: tab, size: 1 }],
  });
  const dataset = {
    datasetId: id(1),
    datasetPath,
    name: "Club",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [
      {
        tableId,
        name: "Guests",
        fields: [
          { fieldId: id(3), name: "Name", type: "text" as const, required: true, unique: false },
        ],
      },
    ],
    operations: [
      {
        operationId: id(4),
        tableId,
        name: "list",
        label: "Read",
        kind: "read" as const,
        access: "owner" as const,
        readOnly: true,
        fieldIds: [id(3)],
      },
    ],
  };
  bridge.dataset.mockImplementation(async (request) => {
    if (request.action === "list") return { kind: "list", datasets: [dataset], nextCursor: null };
    if (request.action === "describe") return { kind: "description", dataset };
    if (request.action !== "invoke") throw Error("Unexpected " + request.action);
    return {
      kind: "invoked",
      revision: 1,
      replayed: false,
      result: {
        rows: [{ id: "007", version: 1, values: { [id(3)]: "River" } }],
        nextCursor: null,
      },
    };
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Open River" }, { timeout: 4000 }));
  const panel = () => screen.getByTestId("collection-record-panel");
  expect(panel().textContent).toContain("River");
  await user.click(screen.getByTestId("activity-chat-list"));
  const trip = await within(screen.getByTestId("side-panel")).findByTestId("explorer-chat-row");
  fireEvent.contextMenu(trip);
  await user.click(await screen.findByRole("menuitem", { name: "Open beside" }));
  const pane = await screen.findByTestId("mock-side-pane-chat");
  const target = { kind: "data", expectedDatasetId: dataset.datasetId, datasetPath, tableId };
  await waitFor(() =>
    expect(JSON.parse(pane.dataset.currentRef || "null")).toEqual({ ...target, recordId: "007" }),
  );
  expect(panel().closest("[hidden]")).toBeNull();
  fireEvent.keyDown(panel(), { key: "Escape" });
  await waitFor(() => expect(JSON.parse(pane.dataset.currentRef || "null")).toEqual(target));
  await user.click(screen.getByRole("button", { name: "Open River" }));
  expect(screen.getByTestId("mock-side-pane-chat")).toBe(pane);
  await waitFor(() =>
    expect(JSON.parse(pane.dataset.currentRef || "null")).toEqual({ ...target, recordId: "007" }),
  );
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
      if (req.action === "checkLocal") {
        return {
          kind: "localChecked",
          appRoot: req.appRoot ?? "apps/trip",
          review: "approved",
          approval: {
            publicationId: `local-${req.appRoot}`,
            appRoot: req.appRoot ?? "apps/trip",
            approved: true,
            sourceRevision: "rev-1",
            approvedAtMs: 1,
          },
          ended: [],
          source: { sourceRevision: "rev-1", sourcePaths: [`${req.appRoot}/index.html`] },
        };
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
            liveReload: false,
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

it("drops a cached Main app share link immediately when switching to Draft while version refresh is still pending", async () => {
  const tripTab = siteTabPath("apps/trip");
  const bridge = makeBridge(
    Promise.resolve({
      ...STORED_STATE,
      aboutVisible: false,
      editorGroups: [{ id: "primary", tabs: [tripTab], activeTab: tripTab, size: 1 }],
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
  const mainVersion = {
    id: "main",
    name: "Main",
    kind: "main" as const,
    createdAtMs: 1,
    canMergeIntoMain: false,
  };
  const draftVersion = {
    id: "v-draft",
    name: "Draft",
    kind: "named" as const,
    createdAtMs: 2,
    canMergeIntoMain: true,
    madeFromVersionId: "main",
  };
  let releaseDraftRefresh: () => void = () => {};
  const draftRefreshGate = new Promise<void>((resolve) => {
    releaseDraftRefresh = resolve;
  });
  let versionReads = 0;
  bridge.listWorkspaceVersions = vi.fn(async () => {
    versionReads += 1;
    if (versionReads === 1) {
      return { versions: [mainVersion, draftVersion], activeVersionId: "main" };
    }
    await draftRefreshGate;
    return { versions: [mainVersion, draftVersion], activeVersionId: "v-draft" };
  });
  bridge.switchWorkspaceVersion = vi.fn(async () => ({
    activeVersionId: "v-draft",
    changedFileCount: 0,
  })) as never;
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
    shareManifest: { ok: true, manifest: { entryPath: "apps/trip/index.html", assets: [] } },
    diagnostics: [],
    authority: { kind: "workspace" },
  };
  bridge.listSites = vi.fn(async () => ({ sites: [site] }));
  Object.assign(bridge, {
    getSitePackage: vi.fn(async () => site),
    onLocalAppsChanged: vi.fn(() => () => undefined),
    startSitePreview: vi.fn(async () => ({
      workspaceId: WORKSPACE.workspaceId,
      siteRoot: "apps/trip",
      mode: "static" as const,
      url: "http://127.0.0.1:41237/",
      generation: 1,
      logs: [],
    })),
    stopSitePreview: vi.fn(async () => undefined),
    onSitePreviewReplaced: vi.fn(() => () => undefined),
    getSitePreviewLogs: vi.fn(async () => ({ logs: [] })),
    publishOwnerApp: vi.fn(async (req: { action: string }) =>
      req.action === "list"
        ? {
            kind: "listed" as const,
            publications: [
              {
                publicationId: "d".repeat(64),
                appRoot: "apps/trip",
                movedToRoot: null,
                successorPublicationId: null,
                manifestUnavailable: false,
                active: true,
                linkCurrent: true,
                operatorTakedown: false,
                audience: "link" as const,
                shareId: "share-main",
                grantId: "grant-main",
                sourceRevision: "rev-1",
              },
            ],
            nextCursor: null,
          }
        : { kind: "listUnavailable" },
    ),
    listRelayShareLinks: vi.fn(async () => ({
      links: [
        {
          shareId: "share-main",
          grantId: "grant-main",
          status: "active" as const,
          revokedAtMs: null,
          access: "view" as const,
          url: "https://share.dohc.app/s/main-only",
          selector: { paths: ["apps/trip"], versionId: null },
        },
      ],
      nextCursor: null,
    })),
  });

  renderWithSettings(bridge, DEFAULT_USER_SETTINGS);
  // On Main, Copy share link is exposed.
  await screen.findByTestId("site-preview-copy-share-link");

  // Switch to Draft while the follow-up listWorkspaceVersions read is held pending.
  const user = userEvent.setup();
  await user.click(screen.getByTestId("version-menu-button"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Draft" }));

  // Even before listWorkspaceVersions settles, the Main Copy share link disappears immediately.
  await waitFor(() => expect(bridge.switchWorkspaceVersion).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByTestId("site-preview-copy-share-link")).toBeNull());

  // Releasing the refresh keeps Copy share link absent on Draft.
  releaseDraftRefresh();
  await waitFor(() =>
    expect(screen.getByTestId("version-menu-button").textContent).toContain("Draft"),
  );
  expect(screen.queryByTestId("site-preview-copy-share-link")).toBeNull();
});
