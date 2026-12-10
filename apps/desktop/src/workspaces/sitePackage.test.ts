import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  listSitePackages as listKnownSitePackages,
  requireExactSiteRoot,
  sharedStaticEntryRelativeToSite,
  shareMountRootForSite,
  type SitePackageInfo,
  staticPreviewOwnerFiles,
  staticPreviewTargetForSite,
} from "./sitePackage";
import { startStaticSitePreview } from "./siteRunner";
import { listFiles } from "./workspaceFiles";
import { createOwnedSiteCatalog } from "./ownedSiteCatalog";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { selectListedSitePackage } from "../testing/sitePackageTestOracle";
import { ListSitesResult } from "../ipc/bridgeContract";

async function listSitePackages(rootPath: string): Promise<SitePackageInfo[]> {
  return listKnownSitePackages(rootPath, await listFiles(rootPath));
}

async function getSitePackage(
  rootPath: string,
  anyPath: string,
  knownSites?: readonly SitePackageInfo[],
  effectiveMode?: SitePackageInfo["configuredPreviewMode"],
): Promise<SitePackageInfo | null> {
  if (knownSites) return selectListedSitePackage(anyPath, knownSites);
  const reads = createOwnedWorkspaceReadPort({
    hasShareState: false,
    searchSources: [],
    repairProjection: async () => new Set<string>(),
    listFiles: (scope) => listFiles(rootPath, scope),
    lookupFiles: (paths) => listFiles(rootPath, { paths }),
  });
  return createOwnedSiteCatalog({ reads: () => reads }).get({ rootPath }, anyPath, effectiveMode);
}

let root: string;

function manifestOf(site: Awaited<ReturnType<typeof listSitePackages>>[number] | undefined) {
  return site?.shareManifest.ok ? site.shareManifest.manifest : null;
}

beforeEach(async () => {
  root = await createTestScratch("dohc-site-packages-");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("shareMountRootForSite", () => {
  it("identifies the containing collaboration mount without narrowing to the site", () => {
    expect(shareMountRootForSite("shared-with-me/alex/portal")).toBe("shared-with-me/alex");
    expect(shareMountRootForSite("shared-with-me/alex")).toBe("shared-with-me/alex");
    // isSharedWithMePath recognizes "Shared-With-Me." as the same reserved
    // segment (a case/Windows-alias variant), but the returned mount root
    // must stay a literal PREFIX of the original root string — a canonical
    // lowercase reconstruction would no longer prefix it, and downstream
    // authority validation checks root.startsWith(mountRoot).
    expect(shareMountRootForSite("Shared-With-Me./alex/portal")).toBe("Shared-With-Me./alex");
    expect(shareMountRootForSite("sites/shared-with-me/alex")).toBeNull();
    expect(shareMountRootForSite("shared-with-me")).toBeNull();
    expect(shareMountRootForSite(".")).toBeNull();
  });

  it("selects a built artifact rather than a package source entry for shared sites", async () => {
    await mkdir(join(root, "shared-with-me", "alex", "portal", "dist", "assets"), {
      recursive: true,
    });
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "package.json"),
      JSON.stringify({ scripts: { build: "vite build" }, dependencies: { vite: "latest" } }),
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "index.html"),
      '<script type="module" src="/src.ts"></script>',
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "index.html"),
      '<script type="module" src="/assets/main.js"></script>',
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "assets", "main.js"),
      'import "./chunk.js"; window.built = true;',
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "assets", "chunk.js"),
      "window.chunk = true;",
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "assets", "unused.js"),
      "window.unused = true;",
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "assets", "main.js.map"),
      "{}",
    );
    await writeFile(
      join(root, "shared-with-me", "alex", "portal", "dist", "alternate.html"),
      "<h1>Alternate</h1>",
    );

    const site = (await listSitePackages(root)).find(
      (candidate) => candidate.root === "shared-with-me/alex/portal",
    );
    expect(site).toBeDefined();
    expect(manifestOf(site)).toEqual({
      entryPath: "shared-with-me/alex/portal/dist/index.html",
      assets: [
        "shared-with-me/alex/portal/dist/assets/chunk.js",
        "shared-with-me/alex/portal/dist/assets/main.js",
      ],
    });
    expect(manifestOf(site)?.assets).not.toContain(
      "shared-with-me/alex/portal/dist/assets/unused.js",
    );
    expect(manifestOf(site)?.assets).not.toContain(
      "shared-with-me/alex/portal/dist/assets/main.js.map",
    );
    expect(manifestOf(site)?.assets).not.toContain(
      "shared-with-me/alex/portal/dist/alternate.html",
    );
    expect(sharedStaticEntryRelativeToSite(site!)).toBe("dist/index.html");
    expect(staticPreviewTargetForSite(site!)).toEqual({
      root: "shared-with-me/alex/portal/dist",
      entry: "index.html",
    });
    const sharedViewSite = {
      ...site!,
      root: "portal",
      entryPath: "portal/index.html",
      packagePath: "portal/package.json",
      sourceFiles: site!.sourceFiles.map((path) =>
        path.replace("shared-with-me/alex/portal", "portal"),
      ),
      authority: { kind: "workspace" as const },
    };
    expect(staticPreviewTargetForSite(sharedViewSite)).toEqual({
      root: "portal",
      entry: "index.html",
    });
    expect(staticPreviewTargetForSite(sharedViewSite, { sharedView: true })).toEqual({
      root: "portal/dist",
      entry: "index.html",
    });
    const target = staticPreviewTargetForSite(site!);
    const ownerFiles = staticPreviewOwnerFiles(site!, target);
    expect(ownerFiles.has("index.html")).toBe(true);
    expect(ownerFiles.has("recipient-only.js")).toBe(false);
    const preview = await startStaticSitePreview(root, target.root, {
      authority: site!.authority,
      entry: target.entry ?? undefined,
    });
    try {
      await expect(fetch(preview.url).then((response) => response.text())).resolves.toContain(
        "/assets/main.js",
      );
    } finally {
      await preview.stop();
    }
    expect(
      sharedStaticEntryRelativeToSite({
        ...site!,
        sourceFiles: site!.sourceFiles.filter((path) => !path.endsWith("dist/index.html")),
      }),
    ).toBeNull();
  });
});

describe("listSitePackages", () => {
  it("discovers sites only from an owner-provided file listing", async () => {
    await mkdir(join(root, "shared-with-me", "alex", "local-site"), {
      recursive: true,
    });
    await writeFile(
      join(root, "shared-with-me", "alex", "local-site", "package.json"),
      JSON.stringify({ scripts: { dev: "vite" } }),
    );

    expect(await listKnownSitePackages(root, { files: [] })).toEqual([]);
  });

  it("serves a configured subdirectory entry from its containing directory", async () => {
    await mkdir(join(root, "public", "assets"), { recursive: true });
    await writeFile(
      join(root, "dohc.json"),
      JSON.stringify({
        type: "app",
        preview: { mode: "static", entry: "public/index.html" },
      }),
    );
    await writeFile(join(root, "public", "index.html"), '<script src="./assets/app.js"></script>');
    await writeFile(join(root, "public", "assets", "app.js"), "window.ready = true;");
    const site = (await listSitePackages(root)).find((candidate) => candidate.root === ".");
    if (!site) throw new Error("Expected the configured root site.");
    const target = staticPreviewTargetForSite(site);
    const preview = await startStaticSitePreview(root, target.root, {
      authority: site.authority,
      entry: target.entry ?? undefined,
    });
    let assetStatus = 0;
    try {
      assetStatus = await fetch(new URL("/assets/app.js", preview.url)).then(
        (response) => response.status,
      );
    } finally {
      await preview.stop();
    }

    expect.soft(target).toEqual({ root: "public", entry: "index.html" });
    expect.soft(assetStatus).toBe(200);
  });

  it("returns static and package sites with inferred scripts and manager", async () => {
    await mkdir(join(root, "report"), { recursive: true });
    await writeFile(join(root, "report", "index.html"), "<h1>Report</h1>");
    await mkdir(join(root, "dash"), { recursive: true });
    await writeFile(
      join(root, "dash", "package.json"),
      JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }),
    );
    await writeFile(join(root, "dash", "pnpm-lock.yaml"), "");

    const sites = await listSitePackages(root);
    expect(sites.map((site) => [site.root, site.kind, site.title])).toEqual([
      ["dash", "package", "dash"],
      ["report", "static", "report"],
    ]);
    expect(sites.find((site) => site.root === "dash")).toMatchObject({
      packageManager: "pnpm",
      scripts: { dev: "vite", build: "vite build" },
      shareManifest: { ok: false, reason: "no-runnable-artifact" },
    });
    expect(manifestOf(sites.find((site) => site.root === "report"))).toEqual({
      entryPath: "report/index.html",
      assets: [],
    });
  });

  it("ignores every browser reference inside HTML comments", async () => {
    await mkdir(join(root, "commented"), { recursive: true });
    await writeFile(
      join(root, "commented", "index.html"),
      [
        '<!-- <img src="private.txt">',
        '<style>@import "commented.css";</style>',
        '<script type="module">import "./commented.js";</script>',
        "-->",
        '<img src="real.png">',
        '<!-- <img src="never-closed.txt">',
      ].join(""),
    );
    await writeFile(join(root, "commented", "private.txt"), "private");
    await writeFile(join(root, "commented", "commented.css"), "private");
    await writeFile(join(root, "commented", "commented.js"), "private");
    await writeFile(join(root, "commented", "never-closed.txt"), "private");
    await writeFile(join(root, "commented", "real.png"), "real");

    const site = (await listSitePackages(root)).find((candidate) => candidate.root === "commented");

    expect(manifestOf(site)?.assets).toEqual(["commented/real.png"]);
  });

  it("does not resolve relative references against an external document base", async () => {
    await mkdir(join(root, "external-base"), { recursive: true });
    await writeFile(
      join(root, "external-base", "index.html"),
      [
        '<base href="https://cdn.example/">',
        '<script src="app.js"></script>',
        '<script src="/private.js"></script>',
      ].join(""),
    );
    await writeFile(join(root, "external-base", "app.js"), "window.localSecret = true;");
    await writeFile(join(root, "external-base", "private.js"), "window.private = true;");
    await mkdir(join(root, "no-base"), { recursive: true });
    await writeFile(join(root, "no-base", "index.html"), '<script src="app.js"></script>');
    await writeFile(join(root, "no-base", "app.js"), "window.local = true;");

    const sites = await listSitePackages(root);

    expect(
      manifestOf(sites.find((candidate) => candidate.root === "external-base"))?.assets,
    ).not.toContain("external-base/app.js");
    expect(
      manifestOf(sites.find((candidate) => candidate.root === "external-base"))?.assets,
    ).not.toContain("external-base/private.js");
    expect(manifestOf(sites.find((candidate) => candidate.root === "no-base"))?.assets).toContain(
      "no-base/app.js",
    );
  });

  it("excludes a mounted share path from a workspace-authority site's own manifest", async () => {
    await mkdir(join(root, "shared-with-me", "alex"), { recursive: true });
    await writeFile(
      join(root, "dohc.json"),
      JSON.stringify({ type: "app", preview: { mode: "static", entry: "index.html" } }),
    );
    await writeFile(
      join(root, "index.html"),
      '<img src="/shared-with-me/alex/photo.png"><script src="./app.js"></script>',
    );
    await writeFile(join(root, "app.js"), "window.ready = true;");
    await writeFile(join(root, "shared-with-me", "alex", "photo.png"), "photo bytes");

    const site = (await listSitePackages(root)).find((candidate) => candidate.root === ".");

    expect(site?.shareManifest.ok).toBe(true);
    expect(manifestOf(site)?.assets).toContain("app.js");
    expect(manifestOf(site)?.assets).not.toContain("shared-with-me/alex/photo.png");
  });

  it("shares the same artifact a configured static preview serves, not a leftover build output", async () => {
    await mkdir(join(root, "static-share", "dist"), { recursive: true });
    await writeFile(
      join(root, "static-share", "dohc.json"),
      JSON.stringify({
        type: "app",
        preview: { mode: "static", entry: "index.html" },
        build: { output: "dist" },
      }),
    );
    await writeFile(join(root, "static-share", "index.html"), '<script src="./app.js"></script>');
    await writeFile(join(root, "static-share", "app.js"), "window.ready = true;");
    await writeFile(
      join(root, "static-share", "dist", "index.html"),
      '<script src="./bundle.js"></script>',
    );
    await writeFile(join(root, "static-share", "dist", "bundle.js"), "window.built = true;");

    const site = (await listSitePackages(root)).find(
      (candidate) => candidate.root === "static-share",
    );

    expect(manifestOf(site)).toEqual({
      entryPath: "static-share/index.html",
      assets: ["static-share/app.js"],
    });
  });

  it("does not trust document.createElement through a receiver that only happens to be named document", async () => {
    await mkdir(join(root, "fake-document"), { recursive: true });
    await writeFile(join(root, "fake-document", "index.html"), '<script src="app.js"></script>');
    await writeFile(
      join(root, "fake-document", "app.js"),
      [
        "const fake = { document: { createElement: () => ({}) } };",
        'const img = fake.document.createElement("img");',
        'img.src = "private.png";',
      ].join("\n"),
    );
    await writeFile(join(root, "fake-document", "private.png"), "image");

    const site = (await listSitePackages(root)).find(
      (candidate) => candidate.root === "fake-document",
    );

    expect(manifestOf(site)?.assets).not.toContain("fake-document/private.png");
  });

  it("refuses to share a manifest whose path exceeds the relay selector's character bound", async () => {
    const segment = "a".repeat(250);
    const nestedDir = join(root, "long-path", segment, segment, segment, segment, segment);
    if (process.platform === "darwin") {
      // macOS limits a whole path to 1024 bytes, so no file a site can read
      // lies past the bound there.
      await expect(mkdir(nestedDir, { recursive: true })).rejects.toMatchObject({
        code: "ENAMETOOLONG",
      });
      return;
    }
    await mkdir(nestedDir, { recursive: true });
    await writeFile(
      join(root, "long-path", "index.html"),
      `<script src="./${segment}/${segment}/${segment}/${segment}/${segment}/x.js"></script>`,
    );
    await writeFile(join(nestedDir, "x.js"), "window.ready = true;");

    const site = (await listSitePackages(root)).find((candidate) => candidate.root === "long-path");

    expect(site?.shareManifest).toMatchObject({
      ok: false,
      reason: "path-too-long",
      limitChars: 1024,
    });
  });

  it("emits exact approved static browser files instead of a recursive site root", async () => {
    await mkdir(join(root, "report", "assets"), { recursive: true });
    await mkdir(join(root, "report", "data"), { recursive: true });
    await mkdir(join(root, "report", "private"), { recursive: true });
    await mkdir(join(root, "report", "vendor", "chart-lib"), { recursive: true });
    await writeFile(
      join(root, "report", "index.html"),
      [
        '<link rel="icon" href="./assets/logo.png">',
        '<link rel="manifest" href="./site.webmanifest">',
        '<img src="./assets/hero.avif">',
        '<script src="./vendor/chart-lib/index.js"></script>',
        "<script src=./app.js></script>",
      ].join(""),
    );
    await writeFile(
      join(root, "report", "app.js"),
      `const label = "secret.json"; window.ready = label; // export ${"x".repeat(5_000)} "secret.json"`,
    );
    await writeFile(join(root, "report", "assets", "hero.avif"), "image");
    await writeFile(join(root, "report", "assets", "icon-192.png"), "image");
    await writeFile(join(root, "report", "assets", "logo.png"), "image");
    await writeFile(join(root, "report", "assets", "shortcut.png"), "image");
    await writeFile(join(root, "report", "assets", "screenshot.png"), "image");
    await writeFile(
      join(root, "report", "site.webmanifest"),
      JSON.stringify({
        start_url: "./start.html",
        icons: [{ src: "./assets/icon-192.png" }],
        screenshots: [{ src: "./assets/screenshot.png" }],
        shortcuts: [{ url: "./shortcut.html", icons: [{ src: "./assets/shortcut.png" }] }],
      }),
    );
    await writeFile(join(root, "report", "shortcut.html"), "<h1>Shortcut</h1>");
    await writeFile(join(root, "report", "start.html"), '<script src="./start.js"></script>');
    await writeFile(join(root, "report", "start.js"), "window.started = true;");
    await writeFile(join(root, "report", "data", "customers.json"), "[]");
    await writeFile(join(root, "report", "vendor", "chart-lib", "index.js"), "library");
    await writeFile(join(root, "report", "private", "secret.json"), "{}");
    await writeFile(join(root, "report", "secret.json"), "{}");
    await writeFile(join(root, "report", "notes.txt"), "private notes");
    await writeFile(join(root, "report", "notes.md"), "private notes");
    await writeFile(join(root, "report", "alternate.html"), "<h1>Alternate</h1>");

    const site = (await listSitePackages(root)).find((candidate) => candidate.root === "report");
    expect(manifestOf(site)).toEqual({
      entryPath: "report/index.html",
      assets: [
        "report/app.js",
        "report/assets/hero.avif",
        "report/assets/icon-192.png",
        "report/assets/logo.png",
        "report/assets/screenshot.png",
        "report/assets/shortcut.png",
        "report/shortcut.html",
        "report/site.webmanifest",
        "report/start.html",
        "report/start.js",
        "report/vendor/chart-lib/index.js",
      ],
    });
    expect(manifestOf(site)?.assets).not.toContain("report/private/secret.json");
    expect(manifestOf(site)?.assets).not.toContain("report/secret.json");
    expect(manifestOf(site)?.assets).not.toContain("report/data/customers.json");
    expect(manifestOf(site)?.assets).not.toContain("report/notes.txt");
    expect(manifestOf(site)?.assets).not.toContain("report/notes.md");
    expect(manifestOf(site)?.assets).not.toContain("report/alternate.html");
  });

  it("fails closed when an exact share manifest would exceed the relay selector cap", async () => {
    await mkdir(join(root, "crowded", "assets"), { recursive: true });
    await writeFile(
      join(root, "crowded", "index.html"),
      Array.from(
        { length: 100 },
        (_, index) => `<script src="./assets/${index}.js"></script>`,
      ).join(""),
    );
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        writeFile(join(root, "crowded", "assets", `${index}.js`), ""),
      ),
    );

    const site = (await listSitePackages(root)).find((candidate) => candidate.root === "crowded");
    expect(site?.shareManifest).toEqual({
      ok: false,
      reason: "file-count",
      limitFiles: 100,
      observedFiles: 101,
    });
  });

  it("marks mounted sites with share authority and keeps owned sites unrestricted", async () => {
    await mkdir(join(root, "owned"), { recursive: true });
    await writeFile(join(root, "owned", "index.html"), "owned");
    await mkdir(join(root, "shared-with-me", "alex", "portal"), { recursive: true });
    await writeFile(join(root, "shared-with-me", "alex", "portal", "index.html"), "shared");

    const sites = await listSitePackages(root);
    expect(sites.find((site) => site.root === "owned")?.authority).toEqual({
      kind: "workspace",
    });
    expect(sites.find((site) => site.root === "shared-with-me/alex/portal")?.authority).toEqual({
      kind: "share",
      mountRoot: "shared-with-me/alex",
    });
  });

  it("drops configured preview commands that explicitly bind outside loopback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const cases = [
        ["loopback-dev", "dev", "vite --host 127.0.0.1", "dev"],
        ["default-dev", "dev", "npm run dev", "dev"],
        ["lan-dev", "dev", "vite --host 192.168.1.1", null],
        ["all-interfaces-dev", "dev", "vite --host", null],
        ["domain-dev", "dev", "next dev -H mysite.local", null],
      ] as const;
      const blockedCases = cases.filter((entry) => entry[3] === null);

      for (const [folder, mode, command] of cases) {
        await mkdir(join(root, folder), { recursive: true });
        await writeFile(
          join(root, folder, "package.json"),
          JSON.stringify({ scripts: { dev: "vite" } }),
        );
        await writeFile(
          join(root, folder, "dohc.json"),
          JSON.stringify({
            type: "app",
            preview: { mode, command },
          }),
        );
      }

      const sites = await listSitePackages(root);
      for (const [folder, , command, slot] of cases) {
        const site = sites.find((entry) => entry.root === folder);
        if (slot) {
          expect(site?.configuredScripts).toMatchObject({ [slot]: command });
        } else {
          expect(site?.configuredScripts).toEqual({});
        }
      }
      expect(warn).toHaveBeenCalledTimes(blockedCases.length);
      for (const [folder, , command] of blockedCases) {
        const warning = warn.mock.calls.find((call) => {
          const detail = call[1] as { configPath?: string } | undefined;
          return (
            call[0] === "[desktop] ignoring configured site command" &&
            detail?.configPath === `${folder}/dohc.json`
          );
        });
        expect(warning, `missing warning for ${command}`).toBeDefined();
        const detail = warning?.[1] as { error?: unknown } | undefined;
        expect(String(detail?.error)).toContain(command);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("does not approve a script a document's own meta CSP blocks with script-src 'none'", async () => {
    await mkdir(join(root, "csp-script-none"), { recursive: true });
    await writeFile(
      join(root, "csp-script-none", "index.html"),
      [
        '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'">',
        '<script src="private.js"></script>',
      ].join(""),
    );
    await writeFile(join(root, "csp-script-none", "private.js"), "console.log(1)");

    const site = (await listSitePackages(root)).find(
      (candidate) => candidate.root === "csp-script-none",
    );

    expect(manifestOf(site)?.assets).not.toContain("csp-script-none/private.js");
  });
});

describe("requireExactSiteRoot", () => {
  it("rejects a stale nested root before starting its detected ancestor", async () => {
    await mkdir(join(root, "ancestor", "stale-child"), { recursive: true });
    await writeFile(
      join(root, "ancestor", "package.json"),
      JSON.stringify({ scripts: { dev: "vite --host 127.0.0.1" } }),
    );

    const requestedRoot = "ancestor/stale-child";
    const sites = await listSitePackages(root);
    const detected = await getSitePackage(root, requestedRoot, sites);
    expect(detected?.root).toBe("ancestor");

    expect(() => requireExactSiteRoot(detected, requestedRoot)).toThrow(
      `Not a detected app: ${requestedRoot}`,
    );

    const exact = await getSitePackage(root, "ancestor", sites);
    expect(requireExactSiteRoot(exact, "ancestor")).toBe(exact);
  });
});

describe("declaredCollections on SitePackageInfo", () => {
  it("extracts single dataset, multi-dataset, versionless, and document collection bindings", async () => {
    await mkdir(join(root, "money"), { recursive: true });
    await writeFile(join(root, "money", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "money", "app.publish.json"),
      JSON.stringify({
        entryPath: "index.tsx",
        datasets: {
          transactions: {
            kind: "dataset",
            datasetPath: "transactions/dataset.json",
            operations: ["list"],
          },
          accounts: {
            kind: "dataset",
            datasetPath: "accounts/dataset.json",
            operations: ["list"],
          },
        },
      }),
    );

    await mkdir(join(root, "workouts"), { recursive: true });
    await writeFile(join(root, "workouts", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "workouts", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        dataset: {
          kind: "dataset",
          datasetPath: "sets/dataset.json",
          operations: ["list"],
        },
      }),
    );

    await mkdir(join(root, "poll"), { recursive: true });
    await writeFile(join(root, "poll", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "poll", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        collection: {
          kind: "collection-create",
          collectionPath: "../responses",
          allowedFields: ["name"],
          requiredFields: ["name"],
          readFields: [],
        },
      }),
    );

    const sites = await listSitePackages(root);
    expect(() => ListSitesResult.parse({ sites })).not.toThrow();
    expect(sites.find((s) => s.root === "money")?.declaredCollections).toEqual({
      datasetPaths: ["accounts/dataset.json", "transactions/dataset.json"],
      collectionPaths: [],
    });
    expect(sites.find((s) => s.root === "workouts")?.declaredCollections).toEqual({
      datasetPaths: ["sets/dataset.json"],
      collectionPaths: [],
    });
    expect(sites.find((s) => s.root === "poll")?.declaredCollections).toEqual({
      datasetPaths: [],
      collectionPaths: ["responses"],
    });
  });

  it("omits declaredCollections for invalid manifests, mounted shares, symlinks, share views, and get() lookups", async () => {
    await mkdir(join(root, "broken"), { recursive: true });
    await writeFile(join(root, "broken", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "broken", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        dataset: { kind: "dataset", datasetPath: "a/dataset.json", operations: ["list"] },
        datasets: {
          b: { kind: "dataset", datasetPath: "b/dataset.json", operations: ["list"] },
        },
      }),
    );

    await mkdir(join(root, "shared-with-me", "alice", "budget"), { recursive: true });
    await writeFile(
      join(root, "shared-with-me", "alice", "budget", "index.tsx"),
      "export default () => null;\n",
    );
    await writeFile(
      join(root, "shared-with-me", "alice", "budget", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        dataset: { kind: "dataset", datasetPath: "money/dataset.json", operations: ["list"] },
      }),
    );

    await mkdir(join(root, "valid"), { recursive: true });
    await writeFile(join(root, "valid", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "valid", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        dataset: { kind: "dataset", datasetPath: "valid/dataset.json", operations: ["list"] },
      }),
    );

    await mkdir(join(root, "linked"), { recursive: true });
    await writeFile(join(root, "linked", "index.tsx"), "export default () => null;\n");
    let linkedManifest = false;
    try {
      await symlink(
        join(root, "valid", "app.publish.json"),
        join(root, "linked", "app.publish.json"),
      );
      linkedManifest = true;
    } catch {
      /* Symlink creation may require privilege on Windows. */
    }

    await mkdir(join(root, "huge"), { recursive: true });
    await writeFile(join(root, "huge", "index.tsx"), "export default () => null;\n");
    await writeFile(
      join(root, "huge", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.tsx",
        dataset: { kind: "dataset", datasetPath: "huge/dataset.json", operations: ["list"] },
        pad: "x".repeat(65 * 1024),
      }),
    );

    const sites = await listSitePackages(root);
    expect(() => ListSitesResult.parse({ sites })).not.toThrow();
    expect(sites.find((s) => s.root === "broken")?.declaredCollections).toBeUndefined();
    expect(
      sites.find((s) => s.root === "shared-with-me/alice/budget")?.declaredCollections,
    ).toBeUndefined();
    expect(sites.find((s) => s.root === "valid")?.declaredCollections).toEqual({
      datasetPaths: ["valid/dataset.json"],
      collectionPaths: [],
    });
    expect(sites.find((s) => s.root === "huge")?.declaredCollections).toBeUndefined();
    if (linkedManifest) {
      // Pass a listing that still includes linked/app.publish.json so the catalog's own
      // handle guard is exercised even though listFiles() already omits symlinks.
      const listedWithSymlink = await listKnownSitePackages(root, {
        files: [
          { path: "linked/index.tsx", kind: "file" },
          { path: "linked/app.publish.json", kind: "file" },
        ],
      });
      expect(
        listedWithSymlink.find((s) => s.root === "linked")?.declaredCollections,
      ).toBeUndefined();
    }

    // Root-level workspace app (".") resolves its declared dataset binding too.
    const rootAppDir = await createTestScratch("dohc-root-app-declared-");
    try {
      await writeFile(join(rootAppDir, "index.tsx"), "export default () => null;\n");
      await writeFile(
        join(rootAppDir, "app.publish.json"),
        JSON.stringify({
          entryPath: "index.tsx",
          dataset: { kind: "dataset", datasetPath: "tasks/dataset.json", operations: ["list"] },
        }),
      );
      const rootSites = await listSitePackages(rootAppDir);
      expect(rootSites.find((s) => s.root === ".")?.declaredCollections).toEqual({
        datasetPaths: ["tasks/dataset.json"],
        collectionPaths: [],
      });
    } finally {
      await rm(rootAppDir, { recursive: true, force: true });
    }

    const reads = createOwnedWorkspaceReadPort({
      hasShareState: false,
      searchSources: [],
      repairProjection: async () => new Set<string>(),
      listFiles: (scope) => listFiles(root, scope),
      lookupFiles: (paths) => listFiles(root, { paths }),
    });
    const catalog = createOwnedSiteCatalog({ reads: () => reads });
    const sharedList = await catalog.list({ rootPath: root, shareView: { shareId: "s1" } });
    expect(sharedList.find((s) => s.root === "valid")?.declaredCollections).toBeUndefined();
    const single = await catalog.get({ rootPath: root }, "valid", null);
    expect(single?.declaredCollections).toBeUndefined();
  });
});
