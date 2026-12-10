import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppPreviewExecution } from "./appPreviewExecution";
import { type SitePreviewExecutionInput } from "../ipc/sitePreviewIpc";
import type { SitePackageInfo } from "./sitePackage";
import {
  buildSite,
  startSiteDevServer,
  startStaticSitePreview,
  type SiteLogEntry,
  type SiteProcessHandle,
} from "./siteRunner";
import { START_CANCELLED_MESSAGE } from "./sitePreviewLifecycle";
import type { ShareViewFiles, ShareViewFilesTarget } from "./shareViewFiles";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";
import { WorkspaceRestrictedError } from "./workspaceTrust";

vi.mock("./siteRunner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./siteRunner")>();
  return {
    ...actual,
    buildSite: vi.fn(),
    startSiteDevServer: vi.fn(),
    startStaticSitePreview: vi.fn(actual.startStaticSitePreview),
  };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close();
  } finally {
    vi.clearAllMocks();
  }
});
const log = (text: string): SiteLogEntry => ({ stream: "stdout", text, at: 10 });

async function harness() {
  const workspaceRoot = await realpath(await createTestScratch("app-preview-execution-"));
  const controller = new AbortController();
  let current = true;
  const app: SitePackageInfo = {
    root: "portal",
    title: "Portal",
    kind: "static",
    confidence: "high",
    entryPath: "portal/index.html",
    configPath: null,
    packagePath: null,
    packageManager: null,
    scripts: {},
    configuredScripts: {},
    configuredPreviewMode: null,
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: ["portal/index.html"],
    shareManifest: { ok: true, manifest: { entryPath: "portal/index.html", assets: [] } },
    diagnostics: [],
    authority: { kind: "workspace" },
  };
  const write = async (path: string, text: string) => {
    const absolute = join(workspaceRoot, path);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, text);
    return absolute;
  };
  await write("portal/index.html", "<h1>Local app</h1>");
  await write("portal/dist/index.html", "<h1>Built app</h1>");
  const input: SitePreviewExecutionInput = {
    workspaceId: "workspace-a",
    workspaceRoot,
    site: app,
    mode: "static",
    sharedView: false,
    signal: controller.signal,
    isCurrent: () => current,
  };
  const readOwner = vi.fn<ShareViewFiles["read"]>(async () => ({
    kind: "asset",
    bytes: Buffer.from("<h1>Owner app</h1>"),
    mediaType: "text/html",
  }));
  const ownerTarget: ShareViewFilesTarget = {
    kind: "mount",
    workspaceId: "workspace-a",
    shareId: "share-1",
  };
  const resolveOwner = vi.fn(
    async (
      _workspace: { workspaceId: string },
      _path: string,
    ): Promise<{ target: ShareViewFilesTarget; path: string } | null> => ({
      target: ownerTarget,
      path: "portal/dist",
    }),
  );
  let files: Pick<ShareViewFiles, "read"> | undefined;
  let resolvePort: typeof resolveOwner | undefined;
  let trusted = true;
  const assertMayRunAppCode = vi.fn(
    async (_workspace: { workspaceId: string; rootPath: string }) => {
      if (!trusted) throw new WorkspaceRestrictedError();
      return () => undefined;
    },
  );
  const execute = createAppPreviewExecution({
    get shareViewFiles() {
      if (!files) throw new Error("File owner not constructed");
      return files;
    },
    get shareViewFilesTargetForPath() {
      if (!resolvePort) throw new Error("Path owner not constructed");
      return resolvePort;
    },
    assertMayRunAppCode,
  });
  files = { read: readOwner };
  resolvePort = resolveOwner;
  const devHandle: SiteProcessHandle = {
    url: "http://127.0.0.1:43210/",
    command: "node",
    args: ["server.js"],
    cwd: join(workspaceRoot, "portal"),
    logs: () => [log("Ready")],
    onExit: () => undefined,
    stop: vi.fn(async () => undefined),
    stillRunning: async () => [],
  };
  vi.mocked(startSiteDevServer).mockResolvedValue(devHandle);
  vi.mocked(buildSite).mockResolvedValue({
    ok: true,
    command: "node",
    args: ["build.js"],
    outputPath: join(workspaceRoot, "portal", "dist"),
    logs: [log("Built")],
    exitCode: 0,
  });
  const run = async () => {
    const execution = await execute(input);
    cleanups.push(() => execution.handle.stop());
    return execution;
  };
  return {
    workspaceRoot,
    controller,
    app,
    input,
    readOwner,
    resolveOwner,
    ownerTarget,
    devHandle,
    execute,
    run,
    write,
    assertMayRunAppCode,
    retire: () => {
      current = false;
    },
    restrict: () => {
      trusted = false;
    },
    replaceFiles: (value: Pick<ShareViewFiles, "read">) => {
      files = value;
    },
    share: async () => {
      app.root = "shared-with-me/alice/portal";
      app.entryPath = `${app.root}/index.html`;
      app.buildOutputs = ["dist"];
      app.sourceFiles = [`${app.root}/dist/index.html`, `${app.root}/dist/assets/app.js`];
      app.authority = { kind: "share", mountRoot: "shared-with-me/alice" };
      await write(`${app.root}/dist/index.html`, "<h1>Changed recipient projection</h1>");
    },
  };
}

describe("app preview execution", () => {
  describe("in Restricted Mode", () => {
    it("checks trust just before it starts a dev server, and starts none", async () => {
      const h = await harness();
      h.app.scripts = { dev: "node server.js" };
      h.restrict();
      await expect(h.execute({ ...h.input, mode: "dev" })).rejects.toThrow(
        WorkspaceRestrictedError,
      );
      expect(h.assertMayRunAppCode).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        rootPath: h.workspaceRoot,
      });
      expect(startSiteDevServer).not.toHaveBeenCalled();
    });
  });

  it("serves the local static entry with the real preparation and static server", async () => {
    const h = await harness();
    const execution = await h.run();
    expect(execution.result).toEqual({ siteRoot: "portal", mode: "static", logs: [] });
    expect(startStaticSitePreview).toHaveBeenCalledWith(h.workspaceRoot, "portal", {
      authority: h.app.authority,
      entry: "index.html",
    });
    await expect(fetch(execution.handle.url).then((response) => response.text())).resolves.toBe(
      "<h1>Local app</h1>",
    );
    expect(h.resolveOwner).not.toHaveBeenCalled();
    expect(h.readOwner).not.toHaveBeenCalled();
    expect(startSiteDevServer).not.toHaveBeenCalled();
    expect(buildSite).not.toHaveBeenCalled();
  });

  it("binds shared static files to the owner and reads its live file port rather than projection bytes", async () => {
    const h = await harness();
    await h.share();
    const execution = await h.run();
    expect(h.resolveOwner).toHaveBeenCalledWith(
      { workspaceId: "workspace-a" },
      `${h.app.root}/dist`,
    );
    const source = vi.mocked(startStaticSitePreview).mock.calls[0]![2].fileSource!;
    expect(source.contains("assets/app.js")).toBe(true);
    expect(source.contains("recipient-only.js")).toBe(false);
    const replacement = vi.fn<ShareViewFiles["read"]>(async () => ({
      kind: "asset",
      bytes: Buffer.from("<h1>Current owner</h1>"),
      mediaType: "text/html",
    }));
    h.replaceFiles({ read: replacement });
    await expect(fetch(execution.handle.url).then((response) => response.text())).resolves.toBe(
      "<h1>Current owner</h1>",
    );
    expect(replacement).toHaveBeenCalledWith(h.ownerTarget, {
      kind: "asset",
      path: "portal/dist/index.html",
    });
    expect(h.readOwner).not.toHaveBeenCalled();
    await expect(source.read("recipient-only.js")).rejects.toThrow(
      "Shared app file is unavailable.",
    );
    expect(h.resolveOwner).toHaveBeenCalledTimes(1);
  });

  it("keeps the share authority bound to its own mount at the real static server", async () => {
    const h = await harness();
    await h.share();
    h.app.authority = { kind: "share", mountRoot: "shared-with-me/another" };
    await expect(h.run()).rejects.toThrow("outside its own shared mount");
    expect(h.readOwner).not.toHaveBeenCalled();
  });

  it("runs the actual command validator before allowing a dev process", async () => {
    const h = await harness();
    h.input.mode = "dev";
    h.app.configuredScripts = { dev: "vite --host 0.0.0.0" };
    await expect(h.run()).rejects.toThrow();
    expect(startSiteDevServer).not.toHaveBeenCalled();
  });

  it("builds with the configured command/output and preserves build metadata and logs", async () => {
    const h = await harness();
    h.input.mode = "build";
    h.app.configuredScripts = { build: "node configured-build.js" };
    h.app.scripts = { build: "node package-build.js" };
    h.app.configuredBuildOutput = "dist";
    h.app.buildOutputs = ["other"];
    const execution = await h.run();
    expect(buildSite).toHaveBeenCalledWith({
      workspaceRoot: h.workspaceRoot,
      siteRoot: "portal",
      command: "node",
      args: ["configured-build.js"],
      output: "dist",
      signal: h.controller.signal,
      assertMayRun: expect.any(Function),
    });
    expect(execution.result).toEqual({
      siteRoot: "portal",
      mode: "build",
      logs: [log("Built")],
      build: {
        ok: true,
        command: "node",
        args: ["build.js"],
        outputPath: join(h.workspaceRoot, "portal/dist"),
        exitCode: 0,
      },
    });
    expect(startStaticSitePreview).toHaveBeenCalledWith(h.workspaceRoot, "portal/dist", {
      authority: h.app.authority,
    });
    await expect(fetch(execution.handle.url).then((response) => response.text())).resolves.toBe(
      "<h1>Built app</h1>",
    );
  });

  it.each(["workspace-root", "outside-alias"] as const)(
    "rejects a build output at %s before starting a static server",
    async (location) => {
      const h = await harness();
      h.input.mode = "build";
      h.app.scripts = { build: "node build.js" };
      let outputPath = h.workspaceRoot;
      if (location === "outside-alias") {
        const outside = await createTestScratch("app-preview-outside-");
        await writeFile(join(outside, "index.html"), "outside");
        outputPath = join(h.workspaceRoot, "portal", "escaped");
        await symlink(outside, outputPath, "junction");
      }
      vi.mocked(buildSite).mockResolvedValue({
        ok: true,
        command: "node",
        args: [],
        outputPath,
        logs: [],
        exitCode: 0,
      });
      await expect(h.run()).rejects.toThrow("Build output escaped the workspace:");
      expect(startStaticSitePreview).not.toHaveBeenCalled();
    },
  );

  it("retains workspace authority when an existing output points inside shared-with-me", async () => {
    const h = await harness();
    h.input.mode = "build";
    h.app.root = ".";
    h.app.configuredBuildOutput = "shared-with-me/alice/portal";
    await h.write("shared-with-me/alice/portal/index.html", "shared bytes");
    await expect(h.run()).rejects.toThrow("inside shared-with-me");
  });

  it("refuses static startup after currentness changes during a held build", async () => {
    const h = await harness();
    h.input.mode = "build";
    h.app.scripts = { build: "node build.js" };
    const reached = deferred<void>();
    const release = deferred<void>();
    vi.mocked(buildSite).mockImplementation(async () => {
      reached.resolve();
      await release.promise;
      return {
        ok: true,
        command: "node",
        args: [],
        outputPath: join(h.workspaceRoot, "portal/dist"),
        logs: [],
        exitCode: 0,
      };
    });
    const pending = h.run();
    const rejected = expect(pending).rejects.toThrow(START_CANCELLED_MESSAGE);
    try {
      await reached.promise;
      h.retire();
    } finally {
      release.resolve();
      await rejected;
    }
    expect(startStaticSitePreview).not.toHaveBeenCalled();
  });
});
