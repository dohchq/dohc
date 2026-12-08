// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../../ipc/bridgeContract";
import { hasApps, useApps, type WorkspaceApps } from "./AppsSection";
import { Explorer, type ExplorerProps } from "./Explorer";
import { siteTabPath } from "./workbenchState";
import { deferred } from "../../testing/deferred";

const app: SitePackageInfo = {
  root: "client-portal",
  title: "Client Portal",
  kind: "package",
  confidence: "high",
  entryPath: "client-portal/index.html",
  configPath: null,
  packagePath: "client-portal/package.json",
  packageManager: "pnpm",
  scripts: { dev: "vite", build: "vite build" },
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: ["dist"],
  sourceFiles: ["client-portal/index.html", "client-portal/package.json"],
  shareManifest: { ok: false, reason: "no-runnable-artifact" },
  diagnostics: [],
  authority: { kind: "workspace" },
};
const docs: SitePackageInfo = { ...app, root: "docs", title: "Docs" };

const bridgeMock = {
  listSites: vi.fn(async (_input: { workspaceId: string }) => ({
    sites: [app],
  })),
};

const notices = { report: vi.fn(), clear: vi.fn() };

type HarnessProps = {
  workspaceId?: string;
  filesSettledRevision?: number;
  enabled?: boolean;
  activePath?: string | null;
  pinnedApps?: readonly string[];
  onOpenPath?: (path: string) => void;
  reveal?: boolean;
  onRevealed?: () => void;
  onApps?: (apps: WorkspaceApps) => void;
  onLookup?: (lookup: string) => void;
};

const noop = () => undefined;

function Harness(props: HarnessProps) {
  const apps = useApps(
    props.workspaceId ?? "ws-apps",
    props.filesSettledRevision ?? 0,
    notices,
    props.enabled ?? true,
  );
  props.onApps?.(apps);
  props.onLookup?.(apps.lookup);
  const activeTab = props.activePath ?? null;
  const explorer: ExplorerProps = {
    workspaceId: props.workspaceId ?? "ws-apps",
    listed: true,
    files: [
      { path: "client-portal/index.html", kind: "file" },
      { path: "docs/index.html", kind: "file" },
      { path: "notes.md", kind: "file" },
    ],
    folders: ["client-portal", "docs"],
    listingRequest: 0,
    editorGroups: [
      { id: "group-1", tabs: activeTab ? [{ path: activeTab }] : [], activeTab, size: 1 },
    ],
    activeEditorGroup: "group-1",
    expandedFolders: [],
    pinned: [],
    newFolderRequest: null,
    onNewPage: noop,
    onOpenFile: props.onOpenPath ?? vi.fn(),
    onActivateTab: noop,
    onCollapseFolders: noop,
    onSetFolderExpanded: noop,
    onToggleFolder: noop,
    onTogglePin: noop,
    collectionFolders: new Set(),
    appFolders: new Set(["client-portal", "docs"]),
    onOpenCollection: noop,
    apps: {
      ...apps,
      pinnedApps: props.pinnedApps ?? [],
      onSetPinned: vi.fn(),
      reveal: props.reveal ?? false,
      onRevealed: props.onRevealed ?? vi.fn(),
    },
    onPathsChanged: noop,
    onImportFiles: noop,
    shareView: null,
    onRefreshShareMounts: noop,
    onUnmountShare: noop,
    onShare: noop,
    onRefresh: () => 0,
    onError: noop,
    onNotice: noop,
    onNewCollection: noop,
  };
  return <Explorer {...explorer} />;
}

function appTitles(seen: WorkspaceApps[]): string[] | null {
  const state = seen[seen.length - 1]?.state;
  return state?.status === "ready" ? state.apps.map((each) => each.title) : null;
}

function pinnedRow(root: string): HTMLElement | undefined {
  return screen
    .queryAllByTestId("sidebar-pinned-row")
    .find((row) => row.dataset.pin === siteTabPath(root));
}

function treeRow(path: string): HTMLElement {
  return screen.getAllByTestId("tree-row").find((row) => row.dataset.path === path)!;
}

beforeEach(() => {
  bridgeMock.listSites.mockReset();
  bridgeMock.listSites.mockResolvedValue({ sites: [app] });
  vi.stubGlobal("dohcDesktop", bridgeMock);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the workspace's Apps read", () => {
  it("reloads detected apps when the settled files revision bumps, including a content-only edit", async () => {
    const view = render(<Harness />);
    await vi.waitFor(() => expect(bridgeMock.listSites).toHaveBeenCalledTimes(1));

    view.rerender(<Harness filesSettledRevision={1} />);

    await vi.waitFor(() => expect(bridgeMock.listSites).toHaveBeenCalledTimes(2));
  });

  it("keeps the apps while a settled listing refetches", async () => {
    const seen: WorkspaceApps[] = [];
    const view = render(<Harness onApps={(apps) => seen.push(apps)} />);
    await vi.waitFor(() => expect(appTitles(seen)).toEqual(["Client Portal"]));
    const refetch = deferred<{ sites: SitePackageInfo[] }>();
    bridgeMock.listSites.mockReturnValueOnce(refetch.promise);

    view.rerender(<Harness filesSettledRevision={1} onApps={(apps) => seen.push(apps)} />);
    await vi.waitFor(() => expect(bridgeMock.listSites).toHaveBeenCalledTimes(2));
    expect(appTitles(seen)).toEqual(["Client Portal"]);

    await act(async () => {
      refetch.resolve({ sites: [app, docs] });
      await refetch.promise;
    });
    expect(appTitles(seen)).toEqual(["Client Portal", "Docs"]);
  });

  it("knows the apps only from an answer for the latest files", async () => {
    const onLookup = vi.fn();
    const seen: WorkspaceApps[] = [];
    const refetch = deferred<{ sites: SitePackageInfo[] }>();
    const view = render(
      <Harness enabled={false} onLookup={onLookup} onApps={(a) => seen.push(a)} />,
    );
    expect(onLookup).toHaveBeenLastCalledWith("unknown");
    view.rerender(<Harness onLookup={onLookup} onApps={(a) => seen.push(a)} />);
    expect(onLookup).toHaveBeenLastCalledWith("pending");
    await vi.waitFor(() => expect(appTitles(seen)).toEqual(["Client Portal"]));
    expect(onLookup).toHaveBeenLastCalledWith("known");

    bridgeMock.listSites.mockReturnValueOnce(refetch.promise);
    view.rerender(
      <Harness filesSettledRevision={1} onLookup={onLookup} onApps={(a) => seen.push(a)} />,
    );
    expect(onLookup).toHaveBeenLastCalledWith("pending");
    await act(async () => {
      refetch.resolve({ sites: [app, docs] });
      await refetch.promise;
    });
    expect(onLookup).toHaveBeenLastCalledWith("known");

    bridgeMock.listSites.mockRejectedValueOnce(new Error("App scan failed"));
    view.rerender(
      <Harness filesSettledRevision={2} onLookup={onLookup} onApps={(a) => seen.push(a)} />,
    );
    await vi.waitFor(() => expect(seen[seen.length - 1]?.state.status).toBe("failed"));
    expect(onLookup).toHaveBeenLastCalledWith("unknown");

    // A retry after failure reports pending until the new lookup settles.
    const retryDeferred = deferred<{ sites: SitePackageInfo[] }>();
    bridgeMock.listSites.mockReturnValueOnce(retryDeferred.promise);
    view.rerender(
      <Harness filesSettledRevision={3} onLookup={onLookup} onApps={(a) => seen.push(a)} />,
    );
    expect(onLookup).toHaveBeenLastCalledWith("pending");
    await act(async () => {
      retryDeferred.resolve({ sites: [app] });
      await retryDeferred.promise;
    });
    expect(onLookup).toHaveBeenLastCalledWith("known");
  });

  it("does not reload detected apps for an unchanged settled files revision", async () => {
    const view = render(<Harness />);
    await vi.waitFor(() => expect(bridgeMock.listSites).toHaveBeenCalledTimes(1));

    view.rerender(<Harness />);
    await Promise.resolve();

    expect(bridgeMock.listSites).toHaveBeenCalledTimes(1);
  });

  it("reads nothing until the workspace is ready", async () => {
    const seen: WorkspaceApps[] = [];
    const view = render(<Harness enabled={false} onApps={(apps) => seen.push(apps)} />);
    await Promise.resolve();
    expect(bridgeMock.listSites).not.toHaveBeenCalled();
    expect(seen[seen.length - 1]?.state.status).toBe("loading");

    view.rerender(<Harness enabled onApps={(apps) => seen.push(apps)} />);
    await vi.waitFor(() => expect(appTitles(seen)).toEqual(["Client Portal"]));
  });

  it("does not let a late workspace response replace the current apps or report a failure", async () => {
    const workspaceA = deferred<{ sites: SitePackageInfo[] }>();
    const workspaceB = deferred<{ sites: SitePackageInfo[] }>();
    bridgeMock.listSites.mockImplementation((input: { workspaceId: string }) =>
      input.workspaceId === "workspace-a" ? workspaceA.promise : workspaceB.promise,
    );
    const seen: WorkspaceApps[] = [];
    const view = render(<Harness workspaceId="workspace-a" onApps={(apps) => seen.push(apps)} />);

    view.rerender(<Harness workspaceId="workspace-b" onApps={(apps) => seen.push(apps)} />);
    await act(async () => {
      workspaceB.resolve({ sites: [{ ...app, title: "Current App" }] });
      await workspaceB.promise;
    });
    expect(appTitles(seen)).toEqual(["Current App"]);

    await act(async () => {
      workspaceA.reject(new Error("Workspace A scan failed"));
      await workspaceA.promise.catch(() => undefined);
    });
    expect(appTitles(seen)).toEqual(["Current App"]);
    expect(notices.report).not.toHaveBeenCalled();
    expect(notices.clear).toHaveBeenCalledWith("apps:workspace-a");
  });

  it("says whether a workspace has apps, as an app settles", async () => {
    bridgeMock.listSites.mockResolvedValueOnce({ sites: [] });
    const seen: WorkspaceApps[] = [];
    const view = render(<Harness onApps={(apps) => seen.push(apps)} />);
    await vi.waitFor(() => expect(seen[seen.length - 1]?.state.status).toBe("ready"));
    expect(hasApps(seen[seen.length - 1]!)).toBe(false);

    view.rerender(<Harness filesSettledRevision={1} onApps={(apps) => seen.push(apps)} />);
    await vi.waitFor(() => expect(hasApps(seen[seen.length - 1]!)).toBe(true));
  });

  it("reports a failed read through the shell's error hook and reads again from its Try again", async () => {
    const failure = new Error("App scan failed");
    bridgeMock.listSites.mockRejectedValueOnce(failure);
    const seen: WorkspaceApps[] = [];
    render(<Harness onApps={(apps) => seen.push(apps)} />);

    await vi.waitFor(() =>
      expect(notices.report).toHaveBeenCalledExactlyOnceWith({
        identity: "apps:ws-apps",
        message: "App scan failed",
        cause: failure,
        retry: expect.any(Function),
      }),
    );
    expect(seen[seen.length - 1]?.state.status).toBe("failed");
    // The tree still lists the App folders; only the read failed.
    expect(treeRow("client-portal")).toBeTruthy();

    const [{ retry }] = notices.report.mock.calls[0] as [{ retry: () => void }];
    act(() => retry());
    await vi.waitFor(() => expect(appTitles(seen)).toEqual(["Client Portal"]));
    expect(bridgeMock.listSites).toHaveBeenCalledTimes(2);
    expect(notices.clear).toHaveBeenLastCalledWith("apps:ws-apps");
  });

  it("takes its Notices row away when the workspace closes", async () => {
    bridgeMock.listSites.mockRejectedValueOnce(new Error("App scan failed"));
    const view = render(<Harness />);
    await vi.waitFor(() => expect(notices.report).toHaveBeenCalledOnce());
    notices.clear.mockClear();

    view.unmount();

    expect(notices.clear).toHaveBeenCalledExactlyOnceWith("apps:ws-apps");
  });
});

describe("Apps in the sidebar", () => {
  it("lists a pinned App in Pinned by its title once the read settles, and opens it", async () => {
    const onOpenPath = vi.fn();
    const user = userEvent.setup();
    render(<Harness pinnedApps={["client-portal"]} onOpenPath={onOpenPath} />);

    // Until the read knows the App, its pin shows nothing, not a plain folder.
    expect(pinnedRow("client-portal")).toBeUndefined();
    await vi.waitFor(() => expect(pinnedRow("client-portal")).toBeDefined());
    const row = pinnedRow("client-portal")!;
    expect(row.textContent).toContain("Client Portal");
    expect(row.querySelector("[data-testid=sidebar-pinned-app-tile]")?.textContent).toBe("C");
    expect(pinnedRow("docs")).toBeUndefined();
    await user.click(row);
    expect(onOpenPath).toHaveBeenCalledWith(siteTabPath("client-portal"));
  });

  it("marks the pinned App whose tab is open", async () => {
    bridgeMock.listSites.mockResolvedValueOnce({ sites: [app, docs] });
    render(<Harness pinnedApps={["client-portal", "docs"]} activePath={siteTabPath("docs")} />);
    await vi.waitFor(() => expect(pinnedRow("docs")).toBeDefined());
    expect(pinnedRow("docs")!.getAttribute("aria-current")).toBe("page");
    expect(pinnedRow("client-portal")!.getAttribute("aria-current")).toBeNull();
  });

  it("opens an App from its folder row, and leaves its source to the chevron", async () => {
    const onOpenPath = vi.fn();
    const user = userEvent.setup();
    render(<Harness onOpenPath={onOpenPath} />);
    await user.click(treeRow("client-portal"));
    expect(onOpenPath).toHaveBeenCalledExactlyOnceWith(siteTabPath("client-portal"));
  });

  it("focuses the first App folder for a request to show the Apps, then ends the request", async () => {
    bridgeMock.listSites.mockResolvedValue({ sites: [app, docs] });
    const onRevealed = vi.fn();
    render(<Harness reveal onRevealed={onRevealed} />);

    await vi.waitFor(() => expect(onRevealed).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(treeRow("client-portal"));
  });

  it("waits for the Apps read before it ends a request to show them", async () => {
    const read = deferred<{ sites: SitePackageInfo[] }>();
    bridgeMock.listSites.mockReturnValueOnce(read.promise);
    const onRevealed = vi.fn();
    render(<Harness reveal onRevealed={onRevealed} />);
    await Promise.resolve();
    expect(onRevealed).not.toHaveBeenCalled();

    await act(async () => {
      read.resolve({ sites: [] });
      await read.promise;
    });
    await vi.waitFor(() => expect(onRevealed).toHaveBeenCalledOnce());
  });
});
