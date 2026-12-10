// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import {
  act,
  cleanup,
  configure,
  render as renderBare,
  screen,
  waitFor,
} from "@testing-library/react";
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
import { shareTargetForSite, SitePreviewPage } from "./SitePreviewPage";
import { deferred } from "../testing/deferred";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

// These wait on async bridge answers and userEvent settles. On a loaded
// machine they can take longer than Testing Library's 1000 ms default, and a
// wait that gives up first fails a test that was about to pass. Every wait
// here runs until the condition holds, within the test's own budget.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

// The workspace shell holds every site preview inside its workspace session.
function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="ws-sites">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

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
  });
});
