import { describe, expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../workspaces/sitePackage";
import { createSitePreviewLifecycle } from "../workspaces/sitePreviewLifecycle";
import type { SitePreviewResultBody } from "./sitePreviewIpc";
import type { StaticSitePreview } from "../workspaces/siteRunner";
import { createStartSitePreviewHandler, type StartSitePreviewDependencies } from "./sitePreviewIpc";
import { WorkspaceRestrictedError } from "../workspaces/workspaceTrust";

interface TestSender {
  id: number;
  destroyed: boolean;
  isDestroyed(): boolean;
}

interface TestEvent {
  trusted: boolean;
  sender: TestSender;
}

interface TestWorkspace {
  workspaceId: string;
  rootPath: string;
  ownerMarker: "canonical";
}

function site(root = "site"): SitePackageInfo {
  return {
    root,
    title: "Site",
    kind: "static",
    confidence: "high",
    entryPath: `${root}/index.html`,
    configPath: null,
    packagePath: null,
    packageManager: null,
    scripts: {},
    configuredScripts: {},
    configuredPreviewMode: "static",
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: [`${root}/index.html`],
    shareManifest: { ok: false, reason: "no-runnable-artifact" },
    diagnostics: [],
    authority: { kind: "workspace" },
  };
}

function harness(
  input: {
    catalogSite?: SitePackageInfo | null;
    sharedView?: boolean;
    activeWorkspaceId?: string;
    trusted?: boolean;
    activeVersionId?: string | (() => Promise<string>);
  } = {},
) {
  const workspace: TestWorkspace = {
    workspaceId: "workspace-1",
    rootPath: "/workspace",
    ownerMarker: "canonical",
  };
  const sender: TestSender = {
    id: 7,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
  let sessionCurrent = true;
  const subjects: Array<{ subject: string; action: string }> = [];
  const get = vi.fn(async () => (input.catalogSite === undefined ? site() : input.catalogSite));
  const handle: StaticSitePreview = {
    url: "http://127.0.0.1:4173/",
    root: "/workspace/site",
    stop: vi.fn(async () => undefined),
  };
  const execute = vi.fn(async (executionInput) => ({
    handle,
    result: {
      siteRoot: executionInput.site.root,
      mode: executionInput.mode,
      logs: [],
    },
  }));
  const lifecycle = createSitePreviewLifecycle<SitePreviewResultBody>({
    allowOrigin: () => () => undefined,
  });
  const assertMayRunAppCode = vi.fn(async (_workspace: TestWorkspace) => {
    if (!(input.trusted ?? true)) throw new WorkspaceRestrictedError();
  });
  const activeVersion = input.activeVersionId;
  const dependencies: StartSitePreviewDependencies<TestEvent, TestSender, TestWorkspace> = {
    activeVersionId:
      typeof activeVersion === "function" ? activeVersion : async () => activeVersion ?? "main",
    authority: {
      requireTrustedSender(event) {
        if (!event.trusted) throw new Error("Untrusted renderer.");
        return event.sender;
      },
      withActiveWorkspace(_sender, workspaceId, subject, action, work) {
        subjects.push({ subject, action });
        if (workspaceId !== workspace.workspaceId) {
          throw new Error("This workspace is not open. Open it again.");
        }
        if ((input.activeWorkspaceId ?? workspace.workspaceId) !== workspaceId) {
          throw new Error(
            `The ${subject} does not target the active workspace. Open the workspace and ${action}.`,
          );
        }
        if (!sessionCurrent) {
          throw new Error(
            `The ${subject} does not target the active workspace. Open the workspace and ${action}.`,
          );
        }
        return work({
          workspace,
          session: { isCurrent: () => sessionCurrent },
        });
      },
    },
    catalog: { list: async () => [], get },
    lifecycle,
    isSharedView: () => input.sharedView ?? false,
    assertMayRunAppCode,
    execute,
  };
  return {
    event: { trusted: true, sender } satisfies TestEvent,
    workspace,
    subjects,
    get,
    execute,
    assertMayRunAppCode,
    handle,
    lifecycle,
    handler: createStartSitePreviewHandler(dependencies),
    retireSession() {
      sessionCurrent = false;
    },
  };
}

describe("start site preview IPC", () => {
  it("rejects dynamic execution in a shared view before catalog or version lookup", async () => {
    const lookup = vi.fn(async () => "main");
    const test = harness({ sharedView: true, activeVersionId: lookup });

    await expect(
      test.handler(test.event, {
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        mode: "build",
        holderId: "tab",
        restart: false,
      }),
    ).rejects.toThrow(
      "Live and built app previews run the app's own code, so they're disabled in a shared view. Use the static preview.",
    );

    expect(lookup).not.toHaveBeenCalled();
    expect(test.get).not.toHaveBeenCalled();
    expect(test.execute).not.toHaveBeenCalled();
  });

  it("rejects dynamic execution from shared-with-me before catalog lookup", async () => {
    const test = harness();

    await expect(
      test.handler(test.event, {
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "shared-with-me/team/site",
        mode: "dev",
        holderId: "tab",
        restart: false,
      }),
    ).rejects.toThrow(
      "Apps opened from shared-with-me use the static preview. Copy it into your own files to run dev or build commands.",
    );

    expect(test.get).not.toHaveBeenCalled();
    expect(test.execute).not.toHaveBeenCalled();
  });

  describe("in Restricted Mode", () => {
    function scripted(): SitePackageInfo {
      return {
        ...site(),
        kind: "package",
        scripts: { dev: "vite", build: "vite build" },
        buildOutputs: ["site/dist"],
      };
    }
    const start = (mode: "static" | "dev" | "build", restart = false) => ({
      workspaceId: "workspace-1",
      versionId: "main",
      siteRoot: "site",
      mode,
      holderId: "tab",
      restart,
    });

    it.each(["dev", "build"] as const)(
      "refuses %s before execution and keeps the preview that shows",
      async (mode) => {
        const test = harness({ catalogSite: scripted(), trusted: false });
        await test.handler(test.event, start("static"));
        expect(test.execute).toHaveBeenCalledTimes(1);

        await expect(test.handler(test.event, start(mode, true))).rejects.toThrow(
          WorkspaceRestrictedError,
        );

        expect(test.assertMayRunAppCode).toHaveBeenCalledWith(test.workspace);
        expect(test.execute).toHaveBeenCalledTimes(1);
        expect(test.handle.stop).not.toHaveBeenCalled();
        await test.lifecycle.stopAll();
      },
    );

    it("refuses a command a dohc.json override names", async () => {
      const test = harness({
        catalogSite: { ...site(), configuredScripts: { dev: "node server.js" } },
        trusted: false,
      });
      await expect(test.handler(test.event, start("dev"))).rejects.toThrow(
        WorkspaceRestrictedError,
      );
      expect(test.execute).not.toHaveBeenCalled();
    });
  });

  it("rejects an inactive workspace before catalog lookup", async () => {
    const test = harness({ activeWorkspaceId: "workspace-2" });

    await expect(
      test.handler(test.event, {
        workspaceId: "workspace-1",
        versionId: "main",
        siteRoot: "site",
        mode: "static",
        holderId: "tab",
        restart: false,
      }),
    ).rejects.toThrow(
      "The app preview request does not target the active workspace. Open the workspace and start the preview again.",
    );

    expect(test.get).not.toHaveBeenCalled();
    expect(test.execute).not.toHaveBeenCalled();
  });

  it("rejects an untrusted sender before parsing", async () => {
    const test = harness();

    await expect(test.handler({ ...test.event, trusted: false }, null)).rejects.toThrow(
      "Untrusted renderer.",
    );

    expect(test.get).not.toHaveBeenCalled();
    expect(test.execute).not.toHaveBeenCalled();
  });
});
