// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceTrustAnswer,
  SitePreviewReplacedEvent,
  StartSitePreviewAnswer,
  GetSitePreviewLogsResult,
  SitePackageInfo,
  SitePackagePayload,
  StartSitePreviewResult,
} from "../ipc/bridgeContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { shareTargetForSite, pickAppProvenanceMoment, SitePreviewPage } from "./SitePreviewPage";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { historyPageFields } from "../testing/historyPageFixture";
import { deferred } from "../testing/deferred";

// These wait on async bridge answers and userEvent settles. On a loaded
// machine they can take longer than Testing Library's 1000 ms default, and a
// wait that gives up first fails a test that was about to pass. Every wait
// here runs until the condition holds, within the test's own budget.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

function readyShare(entryPath: string, assets: string[] = []): SitePackageInfo["shareManifest"] {
  return { ok: true, manifest: { entryPath, assets } };
}

const noRunnableArtifact = {
  ok: false,
  reason: "no-runnable-artifact",
} as const;

const site: SitePackageInfo = {
  root: "report",
  title: "Report",
  kind: "static",
  confidence: "high",
  entryPath: "report/index.html",
  configPath: null,
  packagePath: null,
  packageManager: null,
  scripts: {},
  configuredScripts: {},
  configuredPreviewMode: null,
  configuredBuildOutput: null,
  buildOutputs: [],
  sourceFiles: ["report/index.html"],
  shareManifest: readyShare("report/index.html"),
  diagnostics: [],
  authority: { kind: "workspace" },
};

const workspaceSettingsResult = {
  settings: DEFAULT_WORKSPACE_SETTINGS,
  source: "default" as const,
};

const bridgeMock = {
  onLocalAppsChanged: vi.fn(() => () => undefined),
  getSitePackage: vi.fn(
    async (_payload: SitePackagePayload): Promise<SitePackageInfo | null> => site,
  ),
  getWorkspaceSettings: vi.fn(async () => workspaceSettingsResult),
  startSitePreview: vi.fn(
    async (_payload: { holderId: string; mode: string }): Promise<StartSitePreviewAnswer> => ({
      siteRoot: "report",
      mode: "static" as const,
      url: "http://127.0.0.1:49152/",
      logs: [],
      exited: false,
      generation: 1,
    }),
  ),
  getSitePreviewLogs: vi.fn(async (): Promise<GetSitePreviewLogsResult> => ({
    logs: [],
    exited: false,
  })),
  stopSitePreview: vi.fn(async () => undefined),
  openExternalUrl: vi.fn(async () => undefined),
  onSitePreviewReplaced: vi.fn((listener: (event: SitePreviewReplacedEvent) => void) => {
    replacedListeners.add(listener);
    return () => {
      replacedListeners.delete(listener);
    };
  }),
  readWorkspaceTrust: vi.fn(
    async ({ workspaceId }: { workspaceId: string }): Promise<WorkspaceTrustAnswer> => ({
      workspaceId,
      trusted: trust.trusted,
    }),
  ),
  requestWorkspaceTrust: vi.fn(
    async ({ workspaceId }: { workspaceId: string }): Promise<WorkspaceTrustAnswer> => {
      trust.trusted ||= trust.answer;
      return { workspaceId, trusted: trust.trusted };
    },
  ),
  restrictWorkspace: vi.fn(
    async ({ workspaceId }: { workspaceId: string }): Promise<WorkspaceTrustAnswer> => {
      trust.trusted = false;
      return { workspaceId, trusted: false };
    },
  ),
  onWorkspaceTrustChanged: vi.fn((listener: (event: WorkspaceTrustAnswer) => void) => {
    trustListeners.add(listener);
    return () => {
      trustListeners.delete(listener);
    };
  }),
};
const trust = { trusted: true, answer: true };
const trustListeners = new Set<(event: WorkspaceTrustAnswer) => void>();
const replacedListeners = new Set<(event: SitePreviewReplacedEvent) => void>();
function trustChanged(event: WorkspaceTrustAnswer) {
  trust.trusted = event.trusted;
  act(() => {
    for (const listener of trustListeners) listener(event);
  });
}
function replace(event: SitePreviewReplacedEvent) {
  act(() => {
    for (const listener of replacedListeners) listener(event);
  });
}

describe("SitePreviewPage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    trust.trusted = true;
    trust.answer = true;
    vi.stubGlobal("dohcDesktop", bridgeMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("runs a pinned app in the side panel inside the same sandbox as its tab", async () => {
    const tab = render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
    const tabFrame = await screen.findByTestId("site-preview-frame");
    const tabAttributes = ["sandbox", "referrerpolicy", "src"].map((name) =>
      tabFrame.getAttribute(name),
    );
    tab.unmount();

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" variant="panel" />);
    const frame = await screen.findByTestId("site-preview-frame");
    expect(frame.getAttribute("sandbox")).toBe("allow-forms allow-same-origin allow-scripts");
    expect(["sandbox", "referrerpolicy", "src"].map((name) => frame.getAttribute(name))).toEqual(
      tabAttributes,
    );
    // The side panel's header already names the folder.
    expect(screen.getByText("Report")).toBeTruthy();
    expect(screen.queryByText("report")).toBeNull();
  });

  it("follows a preview another surface started again, and ignores an older one", async () => {
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
    const frame = await screen.findByTestId("site-preview-frame");
    expect(new URL(frame.getAttribute("src") ?? "").port).toBe("49152");
    const { holderId } = bridgeMock.startSitePreview.mock.calls[0]![0];
    const next = (generation: number, port: number): SitePreviewReplacedEvent => ({
      workspaceId: "ws-sites",
      versionId: "main",
      siteRoot: "report",
      holderId,
      generation,
      preview: {
        siteRoot: "report",
        mode: "build",
        url: `http://127.0.0.1:${port}/`,
        logs: [],
        exited: false,
        generation,
      },
    });

    replace(next(3, 49160));
    expect(new URL(screen.getByTestId("site-preview-frame").getAttribute("src") ?? "").port).toBe(
      "49160",
    );
    expect(screen.queryByTestId("site-preview-mode")).toBeNull();
    expect(screen.getByTestId("site-preview-options").getAttribute("title")).toBe(
      "Preview options (Build)",
    );
    await userEvent.click(screen.getByTestId("site-preview-options"));
    expect(screen.getByTestId("site-preview-mode").textContent).toBe("Build");
    expect(screen.getByTestId("site-preview-build").getAttribute("aria-checked")).toBe("true");
    await userEvent.keyboard("{Escape}");
    replace(next(2, 49170));
    replace({ ...next(4, 49180), holderId: "another-surface" });
    expect(new URL(screen.getByTestId("site-preview-frame").getAttribute("src") ?? "").port).toBe(
      "49160",
    );

    replace({ ...next(5, 49190), preview: null });
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
    expect(screen.getByText("Preview stopped.")).toBeTruthy();
    expect(screen.getByTestId("site-preview-restart")).toBeTruthy();
  });

  it("starts the best available preview automatically and embeds the local URL", async () => {
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByText("Report");

    const frame = await screen.findByTestId("site-preview-frame");
    const sandbox = frame.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-forms");
    expect(sandbox).toContain("allow-same-origin");
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-popups");
    expect(sandbox).not.toContain("allow-modals");
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(frame.style.colorScheme).toBe("light");
    expect(frame.style.backgroundColor).toBe("canvas");
    const frameUrl = new URL(frame.getAttribute("src") ?? "");
    expect(frameUrl.origin).toBe("http://127.0.0.1:49152");
    expect(frameUrl.searchParams.has("dohcHostOrigin")).toBe(false);
    expect(bridgeMock.startSitePreview).toHaveBeenCalledWith({
      workspaceId: "ws-sites",
      versionId: "main",
      siteRoot: "report",
      mode: "static",
      holderId: expect.any(String),
      restart: false,
    });
    await userEvent.click(screen.getByTestId("site-preview-options"));
    expect(screen.getByTestId("site-preview-static")).toBeTruthy();
    expect(screen.getByTestId("site-preview-static").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("site-preview-mode").textContent).toBe("Static");
  });

  it("groups toolbar actions by outcome and distinguishes Publish from Share preview files", async () => {
    render(
      <SitePreviewPage
        workspaceId="ws-sites"
        siteRoot="report"
        onShowSource={vi.fn()}
        onShareSite={vi.fn()}
      />,
    );

    await screen.findByTestId("site-preview-frame");
    expect(screen.queryByTestId("site-preview-mode")).toBeNull();
    expect(screen.getByTestId("site-preview-review").textContent).toBe("Publish");
    expect(screen.getByTestId("site-preview-share").getAttribute("aria-label")).toBe(
      "Share preview files",
    );
    expect(screen.getByRole("group", { name: "Open" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Publish and share" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Source and preview" })).toBeTruthy();
  });

  it("names the built-app share action Share preview files and shares the built manifest", async () => {
    const builtSite: SitePackageInfo = {
      ...site,
      kind: "package",
      entryPath: null,
      packagePath: "report/package.json",
      scripts: { build: "vite build" },
      buildOutputs: ["dist"],
      sourceFiles: ["report/package.json", "report/dist/index.html", "report/dist/app.js"],
      shareManifest: {
        ok: true,
        manifest: {
          entryPath: "report/dist/index.html",
          assets: ["report/dist/app.js"],
        },
      },
    };
    bridgeMock.getSitePackage.mockResolvedValue(builtSite);
    bridgeMock.startSitePreview.mockResolvedValue({
      siteRoot: "report",
      mode: "build",
      url: "http://127.0.0.1:49160/",
      logs: [],
      exited: false,
      generation: 1,
    });
    const onShareSite = vi.fn();

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShareSite={onShareSite} />);

    await screen.findByTestId("site-preview-frame");
    const shareButton = screen.getByRole("button", { name: "Share preview files" });
    await userEvent.click(shareButton);
    await waitFor(() =>
      expect(onShareSite).toHaveBeenCalledWith({
        paths: ["report/dist/index.html", "report/dist/app.js"],
        label: "Report",
      }),
    );
  });

  it("allows the approved app toolbar header and actions to wrap in a narrow panel", async () => {
    const appSite: SitePackageInfo = {
      ...site,
      sourceFiles: ["report/index.html", "report/app.publish.json"],
      declaredCollections: { datasetPaths: [], collectionPaths: ["tasks"] },
    };
    const appViewBridge = {
      ...bridgeMock,
      getSitePackage: vi.fn(async () => appSite),
      appView: vi.fn(async (request: { viewId: string }) => ({
        kind: "open" as const,
        viewId: request.viewId,
        url: "http://127.0.0.1:49200/",
        partition: "persist:app-test",
        publicationId: "pub-1",
      })),
      onAppViewEvent: vi.fn(() => () => undefined),
      onLocalAppsChanged: vi.fn(() => () => undefined),
      publishOwnerApp: vi.fn(async () => ({ kind: "localListed" as const, publications: [] })),
    };
    vi.stubGlobal("dohcDesktop", appViewBridge);

    render(
      <SitePreviewPage
        workspaceId="ws-sites"
        siteRoot="report"
        variant="panel"
        version={{ id: "release", name: "Release" }}
      />,
    );

    const review = await screen.findByTestId("app-view-review");
    const header = review.closest("header");
    expect(header?.className).toContain("flex-wrap");
    expect(screen.getByRole("group", { name: "Open" }).parentElement?.className).toContain(
      "flex-wrap",
    );
    const readOnly = screen.getByTestId("site-preview-read-only");
    expect(readOnly.parentElement).toBe(header);
    expect(readOnly.className).toContain("max-w-full");
    expect(screen.getByTestId("app-view-open-browser")).toBeTruthy();
    expect(screen.getByTestId("app-view-inspector-toggle")).toBeTruthy();
  });

  describe("in Restricted Mode", () => {
    const packageApp: SitePackageInfo = {
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite", build: "vite build" },
    };
    const answer = (mode: "static" | "dev" | "build", generation = 1): StartSitePreviewAnswer => ({
      siteRoot: "report",
      mode,
      url: `http://127.0.0.1:${49160 + generation}/`,
      logs: [],
      exited: false,
      generation,
    });
    const starts = () => bridgeMock.startSitePreview.mock.calls.map(([payload]) => payload.mode);

    it("shows the static preview in place of Dev, and runs Dev once the person trusts the workspace", async () => {
      trust.trusted = false;
      bridgeMock.getSitePackage.mockResolvedValue(packageApp);
      bridgeMock.startSitePreview
        .mockResolvedValueOnce(answer("static"))
        .mockResolvedValueOnce(answer("dev", 2));
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

      const state = await screen.findByTestId("restricted-mode-state");
      expect(state.dataset.variant).toBe("band");
      expect(state.textContent).toContain("In Restricted Mode, dohc does not run this app's code.");
      await screen.findByTestId("site-preview-frame");
      expect(starts()).toEqual(["static"]);
      expect(window.localStorage.getItem("dohc.site-preview-mode.v1:ws-sites:report")).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Trust workspace" }));

      expect(bridgeMock.requestWorkspaceTrust).toHaveBeenCalledWith({ workspaceId: "ws-sites" });
      await waitFor(() => expect(starts()).toEqual(["static", "dev"]));
      await waitFor(() => expect(screen.queryByTestId("restricted-mode-state")).toBeNull());
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("starts nothing for an app with no static preview, and stays put when the person stays restricted", async () => {
      trust.trusted = false;
      trust.answer = false;
      bridgeMock.getSitePackage.mockResolvedValue({ ...packageApp, entryPath: null });
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

      const state = await screen.findByTestId("restricted-mode-state");
      expect(state.dataset.variant).toBe("page");
      await userEvent.click(screen.getByRole("button", { name: "Trust workspace" }));
      await waitFor(() => expect(bridgeMock.requestWorkspaceTrust).toHaveBeenCalledTimes(1));
      expect(bridgeMock.startSitePreview).not.toHaveBeenCalled();
      expect(screen.getByTestId("restricted-mode-state")).toBeTruthy();
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("holds back Dev and Build chosen in Preview options", async () => {
      trust.trusted = false;
      bridgeMock.getSitePackage.mockResolvedValue({
        ...packageApp,
        configuredPreviewMode: "static",
      });
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
      await screen.findByTestId("site-preview-frame");
      expect(screen.queryByTestId("restricted-mode-state")).toBeNull();

      for (const mode of ["dev", "build"]) {
        await userEvent.click(screen.getByTestId("site-preview-options"));
        await userEvent.click(screen.getByTestId(`site-preview-${mode}`));
        await screen.findByTestId("restricted-mode-state");
      }
      expect(starts()).toEqual(["static"]);
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("starts over in Restricted Mode when the person restricts the workspace again", async () => {
      bridgeMock.getSitePackage.mockResolvedValue(packageApp);
      bridgeMock.startSitePreview
        .mockResolvedValueOnce(answer("dev"))
        .mockResolvedValueOnce(answer("static", 2));
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
      await screen.findByTestId("site-preview-frame");
      expect(starts()).toEqual(["dev"]);

      trustChanged({ workspaceId: "ws-sites", trusted: false });

      await screen.findByTestId("restricted-mode-state");
      await waitFor(() => expect(starts()).toEqual(["dev", "static"]));
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("holds Dev back while the read failed, and runs it once Try again reads trust", async () => {
      bridgeMock.getSitePackage.mockResolvedValue(packageApp);
      bridgeMock.readWorkspaceTrust.mockRejectedValueOnce(new Error("busy"));
      bridgeMock.startSitePreview
        .mockResolvedValueOnce(answer("static"))
        .mockResolvedValueOnce(answer("dev", 2));
      const reportError = vi.fn();
      render(
        <SitePreviewPage workspaceId="ws-sites" siteRoot="report" reportError={reportError} />,
      );
      await screen.findByTestId("restricted-mode-state");
      await screen.findByTestId("site-preview-frame");
      expect(starts()).toEqual(["static"]);

      await waitFor(() => expect(reportError).toHaveBeenCalled());
      act(() => {
        (reportError.mock.calls[0]![2] as () => void)();
      });

      await waitFor(() => expect(starts()).toEqual(["static", "dev"]));
      await waitFor(() => expect(screen.queryByTestId("restricted-mode-state")).toBeNull());
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("ignores another workspace's trust change", async () => {
      trust.trusted = false;
      bridgeMock.getSitePackage.mockResolvedValue(packageApp);
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
      await screen.findByTestId("restricted-mode-state");
      act(() => {
        for (const listener of trustListeners) listener({ workspaceId: "ws-other", trusted: true });
      });
      expect(starts()).toEqual(["static"]);
      expect(screen.getByTestId("restricted-mode-state")).toBeTruthy();
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("builds nothing for Share, and shares once the person trusts the workspace", async () => {
      trust.trusted = false;
      const needsBuild: SitePackageInfo = {
        ...packageApp,
        entryPath: null,
        shareManifest: noRunnableArtifact,
      };
      const built: SitePackageInfo = {
        ...needsBuild,
        shareManifest: readyShare("report/dist/index.html"),
      };
      bridgeMock.getSitePackage.mockImplementation(async (payload) =>
        payload.effectivePreviewMode === "build" ? built : needsBuild,
      );
      bridgeMock.startSitePreview.mockResolvedValue(answer("build"));
      const onShareSite = vi.fn();
      render(
        <SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShareSite={onShareSite} />,
      );
      await screen.findByTestId("restricted-mode-state");

      await userEvent.click(screen.getByTestId("site-preview-share"));
      await waitFor(() => expect(bridgeMock.getSitePackage).toHaveBeenCalledTimes(2));
      expect(bridgeMock.startSitePreview).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Trust workspace" }));
      await waitFor(() =>
        expect(onShareSite).toHaveBeenCalledWith({
          paths: ["report/dist/index.html"],
          label: "Report",
        }),
      );
      expect(starts()).toEqual(["build"]);
      bridgeMock.getSitePackage.mockReset();
      bridgeMock.getSitePackage.mockResolvedValue(site);
      bridgeMock.startSitePreview.mockReset();
    });
  });

  it("keeps a stored preview mode over the workspace default", async () => {
    window.localStorage.setItem("dohc.site-preview-mode.v1:ws-sites:report", "static");
    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite", build: "vite build" },
      configuredPreviewMode: "dev",
      buildOutputs: ["dist"],
    });
    bridgeMock.getWorkspaceSettings.mockResolvedValueOnce({
      ...workspaceSettingsResult,
      settings: {
        ...workspaceSettingsResult.settings,
        sites: { defaultPreviewMode: "build" },
      },
    });

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByTestId("site-preview-frame");
    expect(bridgeMock.startSitePreview).toHaveBeenCalledWith({
      workspaceId: "ws-sites",
      versionId: "main",
      siteRoot: "report",
      mode: "static",
      holderId: expect.any(String),
      restart: false,
    });
  });

  it("only offers and auto-starts static preview in a relay shared-view workspace", async () => {
    window.localStorage.setItem("dohc.site-preview-mode.v1:ws-sites:report", "dev");
    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite", build: "vite build" },
      buildOutputs: ["dist"],
      sourceFiles: ["report/package.json", "report/src/main.tsx", "report/dist/index.html"],
      shareManifest: readyShare("report/dist/index.html"),
    });
    const onShareSite = vi.fn();

    render(
      <SitePreviewPage
        workspaceId="ws-sites"
        siteRoot="report"
        sharedView
        onShowSource={vi.fn()}
        onOpenSourceBeside={vi.fn()}
        onShareSite={onShareSite}
        shareUrl="https://share.example/s/secret"
      />,
    );

    await screen.findByTestId("site-preview-frame");
    expect(bridgeMock.startSitePreview).toHaveBeenCalledWith({
      workspaceId: "ws-sites",
      versionId: "main",
      siteRoot: "report",
      mode: "static",
      holderId: expect.any(String),
      restart: false,
    });
    expect(screen.queryByTestId("site-preview-options")).toBeNull();
    expect(screen.queryByTestId("site-preview-dev")).toBeNull();
    expect(screen.queryByTestId("site-preview-build")).toBeNull();
    expect(screen.queryByTestId("site-preview-share")).toBeNull();
    expect(screen.queryByTestId("site-preview-copy-share-link")).toBeNull();
    expect(screen.queryByTestId("site-preview-review")).toBeNull();
    expect(screen.queryByTestId("app-view-review")).toBeNull();
    expect(screen.queryByTestId("app-view-data")).toBeNull();
    expect(screen.queryByTestId("app-view-share")).toBeNull();
    expect(screen.queryByTestId("site-preview-open-source-beside")).toBeNull();
    expect(screen.queryByTestId("site-preview-show-source")).toBeNull();
    expect(screen.queryByTestId("app-view-inspector-toggle")).toBeNull();
    expect(screen.getByTestId("site-preview-reload")).toBeTruthy();
    expect(screen.getByTestId("site-preview-open-external")).toBeTruthy();
  });

  it("refreshes the site manifest before preparing a share", async () => {
    const freshSite: SitePackageInfo = {
      ...site,
      sourceFiles: ["report/index.html", "report/fresh.js"],
      shareManifest: readyShare("report/index.html", ["report/fresh.js"]),
    };
    bridgeMock.getSitePackage.mockResolvedValueOnce(site).mockResolvedValueOnce(freshSite);
    const onShareSite = vi.fn();
    const user = userEvent.setup();
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShareSite={onShareSite} />);

    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-share"));

    expect(onShareSite).toHaveBeenCalledWith({
      paths: ["report/index.html", "report/fresh.js"],
      label: "Report",
    });
  });

  it("refuses an ancestor site instead of showing it as this tab's own", async () => {
    const ancestorSite: SitePackageInfo = { ...site, root: "report" };
    bridgeMock.getSitePackage.mockResolvedValueOnce(ancestorSite);
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report/legacy" />);

    await screen.findByText("This app is no longer part of the workspace.");
    expect(screen.queryByText(site.title)).toBeNull();
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
    expect(screen.queryByTestId("site-preview-share")).toBeNull();
    expect(screen.queryByTestId("site-preview-options")).toBeNull();
    expect(bridgeMock.startSitePreview).not.toHaveBeenCalled();
  });

  it("aborts a share when the post-build refresh returns a different site's root than the tab's own", async () => {
    const needsBuildSite: SitePackageInfo = {
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { build: "vite build" },
      shareManifest: noRunnableArtifact,
    };
    const mismatchedRootSite: SitePackageInfo = { ...site, root: "report/legacy" };
    bridgeMock.getSitePackage
      .mockResolvedValueOnce(site)
      .mockResolvedValueOnce(needsBuildSite)
      .mockResolvedValueOnce(mismatchedRootSite);
    const onShareSite = vi.fn();
    const user = userEvent.setup();
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShareSite={onShareSite} />);

    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-share"));

    expect(onShareSite).not.toHaveBeenCalled();
    expect((await screen.findByTestId("site-preview-error")).textContent).toContain(
      "This app is no longer part of the workspace.",
    );
  });

  it("clears a crashed dev preview and keeps its final logs visible", async () => {
    const exitedLogs = deferred<GetSitePreviewLogsResult>();
    const devSite: SitePackageInfo = {
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite" },
    };
    bridgeMock.getSitePackage.mockResolvedValueOnce(devSite);
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "report",
      mode: "dev",
      url: "http://127.0.0.1:49152/",
      logs: [{ stream: "stdout", text: "ready", at: 1 }],
      exited: false,
      generation: 1,
    });
    bridgeMock.getSitePreviewLogs.mockReturnValueOnce(exitedLogs.promise);
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByTestId("site-preview-frame");
    await waitFor(() => expect(bridgeMock.getSitePreviewLogs).toHaveBeenCalled());
    await act(async () => {
      exitedLogs.resolve({
        logs: [
          { stream: "stdout", text: "ready", at: 1 },
          { stream: "stderr", text: "fatal: address became unavailable", at: 2 },
        ],
        exited: true,
      });
      await exitedLogs.promise;
    });

    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
    expect(screen.queryByTestId("site-preview-stop")).toBeNull();
    expect(await screen.findByText(/fatal: address became unavailable/)).toBeTruthy();
  });

  it("does not apply a stale dev-log response after the site context changes", async () => {
    const pendingLogs = deferred<GetSitePreviewLogsResult>();
    const devSite: SitePackageInfo = {
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite" },
    };
    const replacementSite: SitePackageInfo = {
      ...devSite,
      root: "replacement",
      title: "Replacement",
      entryPath: "replacement/index.html",
      packagePath: "replacement/package.json",
      sourceFiles: ["replacement/index.html", "replacement/package.json"],
      shareManifest: readyShare("replacement/index.html"),
    };
    bridgeMock.getSitePackage.mockResolvedValueOnce(devSite).mockResolvedValueOnce(replacementSite);
    bridgeMock.startSitePreview
      .mockResolvedValueOnce({
        siteRoot: "report",
        mode: "dev",
        url: "http://127.0.0.1:49152/",
        logs: [{ stream: "stdout", text: "report ready", at: 1 }],
        exited: false,
        generation: 1,
      })
      .mockResolvedValueOnce({
        siteRoot: "replacement",
        mode: "dev",
        url: "http://127.0.0.1:49153/",
        logs: [{ stream: "stdout", text: "replacement ready", at: 2 }],
        exited: false,
        generation: 1,
      });
    bridgeMock.getSitePreviewLogs.mockReturnValueOnce(pendingLogs.promise).mockResolvedValueOnce({
      logs: [{ stream: "stdout", text: "replacement ready", at: 2 }],
      exited: false,
    });
    const user = userEvent.setup();
    const view = render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-options"));
    await user.click(screen.getByTestId("site-preview-logs-toggle"));
    await waitFor(() => expect(bridgeMock.getSitePreviewLogs).toHaveBeenCalledTimes(1));

    view.rerender(<SitePreviewPage workspaceId="ws-sites" siteRoot="replacement" />);
    await screen.findByText("Replacement");
    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-options"));
    await user.click(screen.getByTestId("site-preview-logs-toggle"));
    await screen.findByText(/replacement ready/);

    await act(async () => {
      pendingLogs.resolve({
        logs: [{ stream: "stdout", text: "stale report output", at: 3 }],
        exited: false,
      });
      await pendingLogs.promise;
    });

    expect(screen.queryByText(/stale report output/)).toBeNull();
    expect(screen.getByText(/replacement ready/)).toBeTruthy();
  });

  it("does not re-render every second when the dev-log ring is unchanged", async () => {
    vi.useFakeTimers();
    try {
      const devSite: SitePackageInfo = {
        ...site,
        kind: "package",
        packagePath: "report/package.json",
        scripts: { dev: "vite" },
      };
      bridgeMock.getSitePackage.mockResolvedValueOnce(devSite);
      bridgeMock.startSitePreview.mockResolvedValueOnce({
        siteRoot: "report",
        mode: "dev",
        url: "http://127.0.0.1:49152/",
        logs: [{ stream: "stdout", text: "ready", at: 1 }],
        exited: false,
        generation: 1,
      });
      // Every poll returns a content-equal but reference-DIFFERENT ring: only
      // the sameLogs bailout keeps the previous state and skips the commit.
      bridgeMock.getSitePreviewLogs.mockImplementation(
        async (): Promise<GetSitePreviewLogsResult> => ({
          logs: [{ stream: "stdout", text: "ready", at: 1 }],
          exited: false,
        }),
      );

      let renders = 0;
      render(
        <Profiler id="site-preview" onRender={() => (renders += 1)}>
          <SitePreviewPage workspaceId="ws-sites" siteRoot="report" />
        </Profiler>,
      );
      // Let load -> auto-start -> first log poll settle, then one more poll so
      // React's first bailed-out set has flushed and renders are steady.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("site-preview-frame")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      const settledRenders = renders;
      const settledPolls = bridgeMock.getSitePreviewLogs.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(bridgeMock.getSitePreviewLogs.mock.calls.length).toBe(settledPolls + 3);
      expect(renders).toBe(settledRenders);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling dev logs while the window is hidden and reads again as it shows", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      bridgeMock.getSitePackage.mockResolvedValueOnce({
        ...site,
        kind: "package",
        packagePath: "report/package.json",
        scripts: { dev: "vite" },
      });
      bridgeMock.startSitePreview.mockResolvedValueOnce({
        siteRoot: "report",
        mode: "dev",
        url: "http://127.0.0.1:49152/",
        logs: [],
        exited: false,
        generation: 1,
      });
      bridgeMock.getSitePreviewLogs.mockImplementation(
        async (): Promise<GetSitePreviewLogsResult> => ({ logs: [], exited: false }),
      );
      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("site-preview-frame")).toBeTruthy();

      visibility.mockReturnValue("hidden");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const hiddenPolls = bridgeMock.getSitePreviewLogs.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(bridgeMock.getSitePreviewLogs.mock.calls.length).toBe(hiddenPolls);

      visibility.mockReturnValue("visible");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(bridgeMock.getSitePreviewLogs.mock.calls.length).toBe(hiddenPolls + 1);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not open a stale share dialog when manifest refresh finishes after site replacement", async () => {
    const pendingRefresh = deferred<SitePackageInfo | null>();
    const buildableSite: SitePackageInfo = {
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite", build: "vite build" },
      buildOutputs: ["dist"],
      sourceFiles: ["report/package.json", "report/src/main.tsx"],
      shareManifest: noRunnableArtifact,
    };
    const replacementSite: SitePackageInfo = {
      ...site,
      root: "replacement",
      title: "Replacement",
      entryPath: "replacement/index.html",
      sourceFiles: ["replacement/index.html"],
      shareManifest: readyShare("replacement/index.html"),
    };
    bridgeMock.getSitePackage
      .mockResolvedValueOnce(buildableSite)
      .mockReturnValueOnce(pendingRefresh.promise)
      .mockResolvedValueOnce(replacementSite);
    bridgeMock.startSitePreview
      .mockResolvedValueOnce({
        siteRoot: "report",
        mode: "dev",
        url: "http://127.0.0.1:49152/",
        logs: [],
        exited: false,
        generation: 1,
      })
      .mockResolvedValueOnce({
        siteRoot: "replacement",
        mode: "static",
        url: "http://127.0.0.1:49153/",
        logs: [],
        exited: false,
        generation: 1,
      });
    const onShareSite = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShareSite={onShareSite} />,
    );

    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-share"));
    await waitFor(() => expect(bridgeMock.getSitePackage).toHaveBeenCalledTimes(2));

    view.rerender(
      <SitePreviewPage workspaceId="ws-sites" siteRoot="replacement" onShareSite={onShareSite} />,
    );
    await screen.findByText("Replacement");

    await act(async () => {
      pendingRefresh.resolve({
        ...buildableSite,
        sourceFiles: [...buildableSite.sourceFiles, "report/dist/index.html"],
        shareManifest: readyShare("report/dist/index.html"),
      });
      await pendingRefresh.promise;
    });

    expect(onShareSite).not.toHaveBeenCalled();
  });

  it("does not repaint the new site with a stale preview-start response after switching sites mid-start", async () => {
    const pendingStart = deferred<StartSitePreviewResult>();
    const replacementSite: SitePackageInfo = {
      ...site,
      root: "replacement",
      title: "Replacement",
      entryPath: "replacement/index.html",
      sourceFiles: ["replacement/index.html"],
      shareManifest: readyShare("replacement/index.html"),
    };
    bridgeMock.getSitePackage.mockResolvedValueOnce(site).mockResolvedValueOnce(replacementSite);
    bridgeMock.startSitePreview.mockReturnValueOnce(pendingStart.promise).mockResolvedValueOnce({
      siteRoot: "replacement",
      mode: "static",
      url: "http://127.0.0.1:49999/",
      logs: [],
      exited: false,
      generation: 1,
    });

    const view = render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);
    await waitFor(() => expect(bridgeMock.startSitePreview).toHaveBeenCalledTimes(1));

    view.rerender(<SitePreviewPage workspaceId="ws-sites" siteRoot="replacement" />);
    const frame = await screen.findByTestId("site-preview-frame");
    expect(new URL(frame.getAttribute("src") ?? "").origin).toBe("http://127.0.0.1:49999");

    await act(async () => {
      pendingStart.resolve({
        siteRoot: "report",
        mode: "static",
        url: "http://127.0.0.1:49152/",
        logs: [],
        exited: false,
        generation: 1,
      });
      await pendingStart.promise;
    });

    const frameAfter = screen.getByTestId("site-preview-frame");
    expect(new URL(frameAfter.getAttribute("src") ?? "").origin).toBe("http://127.0.0.1:49999");
  });

  it("shares explicit root-site browser assets without selecting the workspace", () => {
    expect(
      shareTargetForSite({
        ...site,
        root: ".",
        entryPath: "index.html",
        sourceFiles: [
          "index.html",
          "app.js",
          "assets/logo.png",
          "vendor/chart-lib/dist/index.js",
          "vendor/chart-lib/dist/index.d.ts",
          "notes/private.md",
          "projects/other/index.html",
        ],
        shareManifest: readyShare("index.html", [
          "app.js",
          "assets/logo.png",
          "vendor/chart-lib/dist/index.js",
        ]),
      }),
    ).toEqual({
      paths: ["index.html", "app.js", "assets/logo.png", "vendor/chart-lib/dist/index.js"],
      label: "Report",
    });
  });

  it("fails closed when the authoritative package has no safe share manifest", () => {
    expect(
      shareTargetForSite({
        ...site,
        shareManifest: noRunnableArtifact,
        sourceFiles: ["report/index.html", "report/app.js", "report/private/secret.json"],
      }),
    ).toBeNull();
  });

  it("refuses to render non-loopback preview URLs", async () => {
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "report",
      mode: "static",
      url: "https://example.com/preview",
      logs: [],
      exited: false,
      generation: 1,
    });
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByText("Report");

    expect(
      await screen.findByText(
        "dohc blocked a preview from an untrusted address. Reload the preview.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
    // Disabled, not hidden, so nothing in the toolbar moves; Stop is also surfaced inline.
    expect((screen.getByTestId("site-preview-open-external") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByTestId("site-preview-inline-stop")).toBeTruthy();
    await userEvent.click(screen.getByTestId("site-preview-options"));
    expect(screen.getByTestId("site-preview-reload").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("site-preview-stop")).toBeTruthy();
  });

  it("refuses to render https loopback preview URLs", async () => {
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "report",
      mode: "static",
      url: "https://127.0.0.1:49152/",
      logs: [],
      exited: false,
      generation: 1,
    });
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByText("Report");

    expect(
      await screen.findByText(
        "dohc blocked a preview from an untrusted address. Reload the preview.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
  });

  it("refuses to render authenticated loopback preview URLs", async () => {
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "report",
      mode: "static",
      url: "http://user:pass@127.0.0.1:49152/",
      logs: [],
      exited: false,
      generation: 1,
    });
    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByText("Report");

    expect(
      await screen.findByText(
        "dohc blocked a preview from an untrusted address. Reload the preview.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
  });

  it("does not let a stale stop completion clear a replacement site", async () => {
    const pendingStop = deferred<undefined>();
    bridgeMock.stopSitePreview.mockReturnValueOnce(pendingStop.promise);
    const user = userEvent.setup();
    const view = render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByTestId("site-preview-frame");
    await user.click(screen.getByTestId("site-preview-options"));
    await user.click(screen.getByTestId("site-preview-stop"));

    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      root: "replacement",
      title: "Replacement",
      entryPath: "replacement/index.html",
    });
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "replacement",
      mode: "static",
      url: "http://127.0.0.1:49153/",
      logs: [],
      exited: false,
      generation: 1,
    });
    view.rerender(<SitePreviewPage workspaceId="ws-sites" siteRoot="replacement" />);

    const replacementFrame = await screen.findByTestId("site-preview-frame");
    expect(new URL(replacementFrame.getAttribute("src") ?? "").port).toBe("49153");

    await act(async () => {
      pendingStop.resolve(undefined);
      await pendingStop.promise;
    });

    expect(screen.getByTestId("site-preview-frame")).toBe(replacementFrame);
  });

  it("runs a governed index.html + app.publish.json app in AppView instead of static preview", async () => {
    const appViewBridge = {
      ...bridgeMock,
      appView: vi.fn(async (request: { viewId: string }) => ({
        kind: "unapproved" as const,
        viewId: request.viewId,
      })),
      onAppViewEvent: vi.fn(() => () => undefined),
      onLocalAppsChanged: vi.fn(() => () => undefined),
      publishOwnerApp: vi.fn(async () => ({ kind: "localListed" as const, publications: [] })),
    };
    vi.stubGlobal("dohcDesktop", appViewBridge);
    appViewBridge.getSitePackage.mockResolvedValueOnce({
      ...site,
      root: "weekly-goals",
      title: "Weekly Goals",
      entryPath: "weekly-goals/index.html",
      sourceFiles: [
        "weekly-goals/index.html",
        "weekly-goals/frontend.js",
        "weekly-goals/app.publish.json",
      ],
    });

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="weekly-goals" />);

    expect(await screen.findByTestId("app-view-review")).toBeTruthy();
    expect(await screen.findByText("Review this app to open it here.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Review/ })).toEqual([
      screen.getByTestId("app-view-review"),
    ]);
    expect(screen.queryByTestId("site-preview-frame")).toBeNull();
    expect(screen.queryByTestId("site-preview-options")).toBeNull();
    expect(appViewBridge.startSitePreview).not.toHaveBeenCalled();
  });

  it("offers Review app and no Share on an app the server publishes", async () => {
    const appViewBridge = {
      ...bridgeMock,
      appView: vi.fn(async (request: { viewId: string }) => ({
        kind: "unapproved" as const,
        viewId: request.viewId,
      })),
      onAppViewEvent: vi.fn(() => () => undefined),
      onLocalAppsChanged: vi.fn(() => () => undefined),
      publishOwnerApp: vi.fn(async () => ({ kind: "localListed" as const, publications: [] })),
      getSitePackage: vi.fn(async (): Promise<SitePackageInfo> => ({
        ...site,
        root: "workouts",
        title: "Workouts",
        entryPath: "workouts/index.html",
        sourceFiles: ["workouts/index.html", "workouts/app.publish.json"],
        shareManifest: noRunnableArtifact,
      })),
    };
    vi.stubGlobal("dohcDesktop", appViewBridge);
    const onShareSite = vi.fn();
    const user = userEvent.setup();
    render(
      <SitePreviewPage workspaceId="ws-sites" siteRoot="workouts" onShareSite={onShareSite} />,
    );

    await user.click(await screen.findByTestId("app-view-review"));

    expect(await screen.findByRole("dialog", { name: /Workouts/ })).toBeTruthy();
    expect(screen.queryByTestId("site-preview-share")).toBeNull();
    expect(screen.queryByTestId("site-preview-error")).toBeNull();
    expect(onShareSite).not.toHaveBeenCalled();
  });

  it("keeps dev preview when a package app also has app.publish.json", async () => {
    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite" },
      sourceFiles: ["report/index.html", "report/package.json", "report/app.publish.json"],
    });
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: "report",
      mode: "dev",
      url: "http://127.0.0.1:49152/",
      logs: [],
      exited: false,
      generation: 1,
    });

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" />);

    await screen.findByTestId("site-preview-frame");
    expect(screen.getByTestId("site-preview-review")).toBeTruthy();
    expect(screen.queryByTestId("app-view-review")).toBeNull();
  });

  it("waits for a click before running a promoted app's code", async () => {
    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      kind: "package",
      packagePath: "report/package.json",
      scripts: { dev: "vite" },
      sourceFiles: ["report/index.html", "report/package.json", "report/app.publish.json"],
    });

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" reviewForMembers />);

    expect(await screen.findByText("This app did not start automatically.")).toBeTruthy();
    expect(bridgeMock.startSitePreview).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-preview-restart").textContent).toBe("Run dev preview");
  });

  it("keeps static preview for a workspace-root site even if app.publish.json exists at root", async () => {
    bridgeMock.getSitePackage.mockResolvedValueOnce({
      ...site,
      root: ".",
      entryPath: "index.html",
      sourceFiles: ["index.html", "app.publish.json"],
    });
    bridgeMock.startSitePreview.mockResolvedValueOnce({
      siteRoot: ".",
      mode: "static",
      url: "http://127.0.0.1:49152/",
      logs: [],
      exited: false,
      generation: 1,
    });

    render(<SitePreviewPage workspaceId="ws-sites" siteRoot="." />);

    await screen.findByTestId("site-preview-frame");
    expect(screen.queryByTestId("app-view-review")).toBeNull();
  });

  it("holds preview, AppView, and Review app while active version is unresolved", async () => {
    const appViewBridge = {
      ...bridgeMock,
      getSitePackage: vi.fn(async () => ({
        ...site,
        scripts: { dev: "vite" },
      })),
      appView: vi.fn(async (request: { viewId: string }) => ({
        kind: "unapproved" as const,
        viewId: request.viewId,
      })),
      onAppViewEvent: vi.fn(() => () => undefined),
      onLocalAppsChanged: vi.fn(() => () => undefined),
      publishOwnerApp: vi.fn(async () => ({ kind: "localListed" as const, publications: [] })),
    };
    vi.stubGlobal("dohcDesktop", appViewBridge);
    const view = render(
      <SitePreviewPage
        workspaceId="ws-sites"
        version={{ id: "main", name: "Main" }}
        versionPending
        siteRoot="report"
        onShareSite={vi.fn()}
      />,
    );
    await waitFor(() => expect(appViewBridge.getSitePackage).toHaveBeenCalled());
    expect(appViewBridge.startSitePreview).not.toHaveBeenCalled();
    expect(appViewBridge.appView).not.toHaveBeenCalled();
    expect(screen.queryByText("This app did not start automatically.")).toBeNull();
    expect(screen.queryByTestId("site-preview-restart")).toBeNull();
    const reviewButton = screen.getByTestId("site-preview-review") as HTMLButtonElement;
    expect(reviewButton.disabled).toBe(true);
    await userEvent.click(reviewButton);
    expect(appViewBridge.publishOwnerApp).not.toHaveBeenCalled();
    expect((screen.getByTestId("site-preview-share") as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByTestId("site-preview-options"));
    const devItem = await screen.findByTestId("site-preview-dev");
    const staticItem = screen.getByTestId("site-preview-static");
    expect(devItem.getAttribute("aria-disabled")).toBe("true");
    expect(staticItem.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(devItem);
    await userEvent.click(staticItem);
    expect(appViewBridge.startSitePreview).not.toHaveBeenCalled();

    view.rerender(
      <SitePreviewPage
        workspaceId="ws-sites"
        version={{ id: "feature", name: "Feature" }}
        versionPending={false}
        siteRoot="report"
      />,
    );
    await screen.findByTestId("site-preview-frame");
    expect((screen.getByTestId("site-preview-review") as HTMLButtonElement).disabled).toBe(false);
    expect(appViewBridge.startSitePreview).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-sites",
        versionId: "feature",
        siteRoot: "report",
      }),
    );
  });

  describe("streamlined 36px header, authority gates, and inline failure surfacing", () => {
    it("shows the 36px owner capability app header with Approved vs Source changed · Review, Open source to the side, Data, and share controls", async () => {
      let revision = "a".repeat(64);
      const approvedRevision = "a".repeat(64);
      const localListeners = new Set<(event: { workspaceId: string }) => void>();
      const appSite: SitePackageInfo = {
        ...site,
        root: "weekly-goals",
        title: "Weekly Goals",
        entryPath: "weekly-goals/index.html",
        sourceFiles: [
          "weekly-goals/index.html",
          "weekly-goals/frontend.js",
          "weekly-goals/app.publish.json",
        ],
        shareManifest: noRunnableArtifact,
      };
      const appViewBridge = {
        ...bridgeMock,
        platform: "win32" as const,
        getSitePackage: vi.fn(async () => appSite),
        appView: vi.fn(async (request: { viewId: string }) => ({
          kind: "opened" as const,
          viewId: request.viewId,
          url: "http://127.0.0.1:49200/",
          partition: "dohc-app-view-1",
          publicationId: "b".repeat(64),
        })),
        onAppViewEvent: vi.fn(() => () => undefined),
        onLocalAppsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
          localListeners.add(listener);
          return () => {
            localListeners.delete(listener);
          };
        }),
        listRelayShareLinks: vi.fn(async () => ({ links: [] })),
        cloudStatus: vi.fn(async () => ({ workspaceSynced: false })),
        getUserSettings: vi.fn(async () => ({
          settings: { apps: { sendToPhones: false } },
        })),
        publishOwnerApp: vi.fn(async (request: { action: string }) => {
          if (request.action === "listLocal") {
            return {
              kind: "localListed" as const,
              publications: [
                {
                  publicationId: "b".repeat(64),
                  appRoot: "weekly-goals",
                  sourceRevision: approvedRevision,
                  approved: true,
                  active: true,
                  title: "Weekly Goals",
                  createdAtMs: 1,
                },
              ],
            };
          }
          if (request.action === "checkLocal") {
            return {
              kind: "localChecked" as const,
              appRoot: "weekly-goals",
              sourceRevision: revision,
              sourcePaths: appSite.sourceFiles,
            };
          }
          if (request.action === "listStaged") {
            return { kind: "stagedListed" as const, stages: [] };
          }
          if (request.action === "list") {
            return { kind: "listed" as const, publications: [] };
          }
          return { kind: "localListed" as const, publications: [] };
        }),
      };
      vi.stubGlobal("dohcDesktop", appViewBridge);
      const user = userEvent.setup();
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const onOpenSourceBeside = vi.fn();
      const onShowSource = vi.fn();

      const view = render(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="weekly-goals"
          onOpenSourceBeside={onOpenSourceBeside}
          onShowSource={onShowSource}
          onShareSite={vi.fn()}
        />,
      );

      const header = await screen.findByTestId("site-preview-header");
      expect(header.className).toContain("min-h-9");
      expect(screen.getByText("Weekly Goals")).toBeTruthy();

      const statusTrigger = await screen.findByTestId("app-view-review");
      await waitFor(() => expect(statusTrigger.getAttribute("data-status")).toBe("approved"));
      expect(statusTrigger.textContent).toContain("Approved");
      expect(screen.queryByTestId("site-preview-share")).toBeNull();
      expect(screen.getByTestId("app-view-share")).toBeTruthy();

      // Open source to the side passes the app's real source entry path.
      await user.click(screen.getByTestId("site-preview-open-source-beside"));
      expect(onOpenSourceBeside).toHaveBeenCalledExactlyOnceWith("weekly-goals/index.html");
      expect(onShowSource).not.toHaveBeenCalled();

      // Data button opens the existing OwnerAppPublication dialog directly.
      await user.click(screen.getByTestId("app-view-data"));
      expect(await screen.findByTestId("app-publication-dialog")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());

      // Source changed switches status mark to amber "Source changed · Review" and opens review dialog.
      revision = "c".repeat(64);
      act(() => {
        for (const listener of localListeners) listener({ workspaceId: "ws-sites" });
      });
      await waitFor(() => expect(statusTrigger.getAttribute("data-status")).toBe("changed"));
      expect(screen.getByRole("button", { name: "Source changed · Review" })).toBe(statusTrigger);
      await user.click(statusTrigger);
      expect(await screen.findByTestId("app-publication-dialog")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());

      // Active authorized share URL swaps Share for Copy share link using the clipboard pattern.
      view.rerender(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="weekly-goals"
          onOpenSourceBeside={onOpenSourceBeside}
          onShowSource={onShowSource}
          shareUrl="https://share.example/s/live-token?app=bbbb"
        />,
      );
      expect(screen.queryByTestId("app-view-share")).toBeNull();
      await user.click(screen.getByTestId("site-preview-copy-share-link"));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        "https://share.example/s/live-token?app=bbbb",
      );
    });

    it("falls back cleanly from Open source to the side to onShowSource when onOpenSourceBeside is absent or no source file exists", async () => {
      const onShowSource = vi.fn();
      const onOpenSourceBeside = vi.fn();
      const user = userEvent.setup();

      const view = render(
        <SitePreviewPage workspaceId="ws-sites" siteRoot="report" onShowSource={onShowSource} />,
      );
      await screen.findByTestId("site-preview-frame");
      await user.click(screen.getByTestId("site-preview-open-source-beside"));
      expect(onShowSource).toHaveBeenCalledTimes(1);

      // When the site has no source entry file path, fall back to onShowSource instead of calling onOpenSourceBeside.
      bridgeMock.getSitePackage.mockResolvedValueOnce({
        ...site,
        root: "empty-app",
        title: "Empty App",
        entryPath: null,
        packagePath: null,
        configPath: null,
        sourceFiles: [],
        shareManifest: noRunnableArtifact,
      });
      view.rerender(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="empty-app"
          onOpenSourceBeside={onOpenSourceBeside}
          onShowSource={onShowSource}
        />,
      );
      await screen.findByText("Empty App");
      await user.click(screen.getByTestId("site-preview-open-source-beside"));
      expect(onOpenSourceBeside).not.toHaveBeenCalled();
      expect(onShowSource).toHaveBeenCalledTimes(2);
    });

    it("exposes zero owner-only controls for a mounted received-share App inside an owned workspace", async () => {
      const mountedShareSite: SitePackageInfo = {
        ...site,
        root: "shared/report",
        title: "Mounted Shared Report",
        kind: "package",
        entryPath: "shared/report/index.html",
        packagePath: "shared/report/package.json",
        scripts: { dev: "vite", build: "vite build" },
        buildOutputs: ["dist"],
        sourceFiles: [
          "shared/report/index.html",
          "shared/report/dist/index.html",
          "shared/report/package.json",
          "shared/report/app.publish.json",
        ],
        shareManifest: readyShare("shared/report/dist/index.html"),
        authority: { kind: "share", mountRoot: "shared/report" },
      };
      bridgeMock.getSitePackage.mockResolvedValueOnce(mountedShareSite);
      bridgeMock.startSitePreview.mockResolvedValueOnce({
        siteRoot: "shared/report",
        mode: "static",
        url: "http://127.0.0.1:49177/",
        logs: [],
        exited: false,
        generation: 1,
      });

      render(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="shared/report"
          sharedView={false}
          onOpenSourceBeside={vi.fn()}
          onShowSource={vi.fn()}
          onShareSite={vi.fn()}
          shareUrl="https://share.example/s/must-never-show"
        />,
      );

      await screen.findByTestId("site-preview-frame");
      expect(screen.getByTestId("site-preview-shared-label").textContent).toBe("Shared");
      expect(bridgeMock.startSitePreview).toHaveBeenCalledWith(
        expect.objectContaining({ siteRoot: "shared/report", mode: "static" }),
      );
      expect(screen.queryByTestId("app-view-review")).toBeNull();
      expect(screen.queryByTestId("site-preview-review")).toBeNull();
      expect(screen.queryByTestId("app-view-data")).toBeNull();
      expect(screen.queryByTestId("app-view-share")).toBeNull();
      expect(screen.queryByTestId("site-preview-share")).toBeNull();
      expect(screen.queryByTestId("site-preview-copy-share-link")).toBeNull();
      expect(screen.queryByTestId("site-preview-open-source-beside")).toBeNull();
      expect(screen.queryByTestId("site-preview-show-source")).toBeNull();
      expect(screen.queryByTestId("app-view-inspector-toggle")).toBeNull();
      expect(screen.queryByTestId("site-preview-options")).toBeNull();
      expect(screen.getByTestId("site-preview-reload")).toBeTruthy();
      expect(screen.getByTestId("site-preview-open-external")).toBeTruthy();
    });

    it("houses mode switcher, Reload, Stop, and Logs inside the Preview popover, supports keyboard reload, and auto-surfaces crash and start-failure controls inline", async () => {
      const exitedLogs = deferred<GetSitePreviewLogsResult>();
      const devSite: SitePackageInfo = {
        ...site,
        kind: "package",
        packagePath: "report/package.json",
        scripts: { dev: "vite", build: "vite build" },
      };
      bridgeMock.getSitePackage.mockResolvedValue(devSite);
      bridgeMock.startSitePreview
        .mockResolvedValueOnce({
          siteRoot: "report",
          mode: "dev",
          url: "http://127.0.0.1:49152/",
          logs: [{ stream: "stdout", text: "dev ready", at: 1 }],
          exited: false,
          generation: 1,
        })
        .mockRejectedValueOnce(new Error("port busy"))
        .mockResolvedValueOnce({
          siteRoot: "report",
          mode: "dev",
          url: "http://127.0.0.1:49155/",
          logs: [{ stream: "stdout", text: "recovered", at: 3 }],
          exited: false,
          generation: 2,
        });
      bridgeMock.getSitePreviewLogs
        .mockResolvedValueOnce({
          logs: [{ stream: "stdout", text: "dev ready", at: 1 }],
          exited: false,
        })
        .mockReturnValueOnce(exitedLogs.promise)
        .mockResolvedValue({
          logs: [{ stream: "stdout", text: "recovered", at: 3 }],
          exited: false,
        });
      const user = userEvent.setup();

      render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" focused />);

      const frame = await screen.findByTestId("site-preview-frame");
      // Active mode indicator on the compact Preview popover trigger; logs hidden until opened.
      expect(screen.getByTestId("site-preview-active-mode").textContent).toBe("Dev");
      expect(screen.queryByTestId("site-preview-stop")).toBeNull();
      expect(screen.queryByTestId("site-preview-logs")).toBeNull();

      // Keyboard shortcut (F5) reloads the loopback preview iframe even with popover closed.
      const beforeReload = frame.getAttribute("src");
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true }));
      });
      await waitFor(() =>
        expect(screen.getByTestId("site-preview-frame").getAttribute("src")).not.toBe(beforeReload),
      );

      // Opening the Preview popover reveals modes, Reload, Stop, and Logs toggle.
      await user.click(screen.getByTestId("site-preview-options"));
      expect(screen.getByTestId("site-preview-dev")).toBeTruthy();
      expect(screen.getByTestId("site-preview-build")).toBeTruthy();
      expect(screen.getByTestId("site-preview-static")).toBeTruthy();
      expect(screen.getByTestId("site-preview-reload")).toBeTruthy();
      expect(screen.getByTestId("site-preview-stop")).toBeTruthy();
      expect(screen.getByTestId("site-preview-logs-toggle")).toBeTruthy();
      await user.keyboard("{Escape}");

      // Dev server crash auto-surfaces inline failure bar (Restart + Logs) and expanded logs outside popover.
      await act(async () => {
        exitedLogs.resolve({
          logs: [
            { stream: "stdout", text: "dev ready", at: 1 },
            { stream: "stderr", text: "crash: EADDRINUSE", at: 2 },
          ],
          exited: true,
        });
        await exitedLogs.promise;
      });

      const failureBar = await screen.findByTestId("site-preview-failure-bar");
      expect(failureBar.textContent).toContain("Dev server exited.");
      expect(screen.getByTestId("site-preview-inline-restart")).toBeTruthy();
      expect(screen.getByTestId("site-preview-inline-logs")).toBeTruthy();
      expect(screen.getByTestId("site-preview-logs")).toBeTruthy();
      expect(screen.getByText(/crash: EADDRINUSE/)).toBeTruthy();

      // Clicking inline Restart when start fails auto-surfaces error banner with inline Restart outside popover.
      await user.click(screen.getByTestId("site-preview-inline-restart"));
      const errorBanner = await screen.findByTestId("site-preview-error");
      expect(errorBanner.textContent).toContain("port busy");
      expect(screen.getByTestId("site-preview-inline-restart")).toBeTruthy();

      // Clicking inline Restart again recovers the preview cleanly.
      await user.click(screen.getByTestId("site-preview-inline-restart"));
      await screen.findByTestId("site-preview-frame");
      expect(screen.queryByTestId("site-preview-failure-bar")).toBeNull();
      expect(screen.queryByTestId("site-preview-error")).toBeNull();
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });

    it("renders live icon and summary overrides and clears them immediately when null", async () => {
      bridgeMock.getSitePackage.mockResolvedValue({
        ...site,
        icon: "✈️",
        summary: "Day-by-day stops and bookings",
      });
      const view = render(<SitePreviewPage workspaceId="ws-sites" siteRoot="report" focused />);
      await screen.findByTestId("site-preview-frame");

      const header = screen.getByTestId("site-preview-header");
      expect(header.textContent).toContain("✈️");
      expect(screen.getByTestId("site-preview-summary").textContent).toBe(
        "Day-by-day stops and bookings",
      );

      // Live props update immediately without reloading the site package.
      view.rerender(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="report"
          focused
          icon="🧾"
          summary="Split shared trip expenses"
        />,
      );
      expect(header.textContent).toContain("🧾");
      expect(screen.getByTestId("site-preview-summary").textContent).toBe(
        "Split shared trip expenses",
      );

      // Explicit null clears a removed icon and summary while undefined preserves loaded values.
      view.rerender(
        <SitePreviewPage
          workspaceId="ws-sites"
          siteRoot="report"
          focused
          icon={null}
          summary={null}
        />,
      );
      expect(header.textContent).not.toContain("🧾");
      expect(header.textContent).not.toContain("✈️");
      expect(screen.queryByTestId("site-preview-summary")).toBeNull();
      bridgeMock.getSitePackage.mockResolvedValue(site);
    });
  });

  describe("App provenance cue", () => {
    it("shows the newest non-build-output change inside the header and opens filtered App history on click", async () => {
      const user = userEvent.setup();
      const onOpenAppHistory = vi.fn();
      const listEngineMoments = vi.fn(async () => ({
        ...historyPageFields,
        latestMomentOrder: 2,
        activeVersionId: "main",
        nextCursor: null,
        moments: [
          {
            id: "m-dist",
            versionId: "main",
            path: "report/dist/index-abc.js",
            recordedAtMs: Date.now() - 10_000,
            operation: "write" as const,
            origin: "local-file" as const,
            momentOrder: 2,
          },
          {
            id: "m-src",
            versionId: "main",
            path: "report/index.html",
            recordedAtMs: Date.now() - 60_000,
            operation: "write" as const,
            origin: "api" as const,
            liveAuthorName: "Ada",
            authors: [{ kind: "human" as const, humanId: "u-1", humanName: "Ada" }],
            authorPresentations: [{ group: "", hue: null, self: false }],
            momentOrder: 1,
          },
        ],
      }));
      (
        window.dohcDesktop as unknown as { listEngineMoments: typeof listEngineMoments }
      ).listEngineMoments = listEngineMoments;

      render(
        <WorkspaceSessionProvider workspaceId="ws-sites">
          <SitePreviewPage
            workspaceId="ws-sites"
            siteRoot="report"
            historyEnabled
            onOpenAppHistory={onOpenAppHistory}
          />
        </WorkspaceSessionProvider>,
      );

      const cue = await screen.findByTestId("app-provenance-change");
      expect(screen.getByTestId("site-preview-header").contains(cue)).toBe(true);
      expect(cue.textContent).toContain("Ada");
      expect(cue.getAttribute("title")).toContain("index.html");
      expect(listEngineMoments).toHaveBeenCalledWith({
        workspaceId: "ws-sites",
        pathPrefix: "report",
        limit: 10,
      });

      await user.click(cue);
      expect(onOpenAppHistory).toHaveBeenCalledWith("report", "Report");
    });

    it("hides the provenance cue on version preview tabs, panel variants, approving tabs, and mounted share apps", async () => {
      const listEngineMoments = vi.fn(async () => ({
        ...historyPageFields,
        latestMomentOrder: 1,
        activeVersionId: "main",
        nextCursor: null,
        moments: [
          {
            id: "m-1",
            versionId: "main",
            path: "report/index.html",
            recordedAtMs: Date.now() - 60_000,
            operation: "write" as const,
            origin: "api" as const,
            momentOrder: 1,
          },
        ],
      }));
      (
        window.dohcDesktop as unknown as { listEngineMoments: typeof listEngineMoments }
      ).listEngineMoments = listEngineMoments;

      // Version preview tab
      const r1 = render(
        <WorkspaceSessionProvider workspaceId="ws-sites">
          <SitePreviewPage
            workspaceId="ws-sites"
            siteRoot="report"
            historyEnabled
            version={{ id: "v-1", name: "Draft" }}
          />
        </WorkspaceSessionProvider>,
      );
      await screen.findByTestId("site-preview-version");
      expect(screen.queryByTestId("app-provenance-change")).toBeNull();
      expect(listEngineMoments).not.toHaveBeenCalled();
      r1.unmount();

      // Mounted share app (authority.kind === "share")
      bridgeMock.getSitePackage.mockResolvedValueOnce({
        ...site,
        authority: { kind: "share", mountRoot: "shared-with-me/Team" },
      });
      const r2 = render(
        <WorkspaceSessionProvider workspaceId="ws-sites">
          <SitePreviewPage workspaceId="ws-sites" siteRoot="report" historyEnabled />
        </WorkspaceSessionProvider>,
      );
      await screen.findByTestId("site-preview-shared-label");
      expect(screen.queryByTestId("app-provenance-change")).toBeNull();
      expect(listEngineMoments).not.toHaveBeenCalled();
      r2.unmount();

      // Hidden tab defers fetching until visible
      const r3 = render(
        <WorkspaceSessionProvider workspaceId="ws-sites">
          <SitePreviewPage
            workspaceId="ws-sites"
            siteRoot="report"
            historyEnabled
            visible={false}
          />
        </WorkspaceSessionProvider>,
      );
      await screen.findByTestId("site-preview-header");
      expect(listEngineMoments).not.toHaveBeenCalled();
      r3.rerender(
        <WorkspaceSessionProvider workspaceId="ws-sites">
          <SitePreviewPage workspaceId="ws-sites" siteRoot="report" historyEnabled visible />
        </WorkspaceSessionProvider>,
      );
      await screen.findByTestId("app-provenance-change");
      expect(listEngineMoments).toHaveBeenCalledTimes(1);
      r3.unmount();
    });

    it("falls back to build output when every returned change is under dist/", () => {
      const distOnly = [
        {
          id: "m-dist",
          versionId: "main",
          path: "report/dist/app.js",
          recordedAtMs: 100,
          operation: "write" as const,
          origin: "local-file" as const,
          momentOrder: 1,
        },
      ];
      expect(pickAppProvenanceMoment(distOnly, "report")?.id).toBe("m-dist");
    });
  });
});
