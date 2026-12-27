import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  listSitePackages as listKnownSitePackages,
  listSiteRoots,
  type SitePackageInfo,
} from "./sitePackage";
import { listFiles } from "./workspaceFiles";
import { createOwnedSiteCatalog } from "./ownedSiteCatalog";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { ListSitesResult } from "../ipc/bridgeContract";

async function listSitePackages(rootPath: string): Promise<SitePackageInfo[]> {
  return listKnownSitePackages(rootPath, await listFiles(rootPath));
}

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-site-packages-");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("listSitePackages", () => {
  it("matches a full source scan for workspace, nested, sibling and mounted sites", async () => {
    const paths = [
      "app/nested/index.html",
      "app-old/index.html",
      "app",
      "app/a.js",
      ".dohc/private.json",
      "app.css",
      "index.html",
      "app/Z.js",
      "app0/index.html",
      "app/index.html",
      "app",
      "app/a.js",
      "shared-with-me/alex/工具/index.html",
      "app/nested/assets/é.png",
      "app/dist/index.html",
    ];
    const listing = { files: paths.map((path) => ({ path, kind: "file" as const })) };
    const expected = [".", "app", "app-old", "app/nested", "app0", "shared-with-me/alex/工具"]
      .sort((a, b) => a.localeCompare(b))
      .map((root) => ({
        root,
        sourceFiles: paths
          .filter((path) =>
            root === "."
              ? !path.startsWith(".dohc/")
              : path === root || path.startsWith(`${root}/`),
          )
          .sort(),
      }));

    for (const sites of [
      await listKnownSitePackages(root, listing),
      await listSiteRoots(root, listing),
    ]) {
      expect(sites.map(({ root, sourceFiles }) => ({ root, sourceFiles }))).toEqual(expected);
    }
  });

  it("keeps the app listing readable when one package has too many script warnings", async () => {
    await mkdir(join(root, "demo"));
    const scripts = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => ["x".repeat(201) + i, "unused"]),
    );
    await writeFile(
      join(root, "demo", "package.json"),
      JSON.stringify({ scripts: { ...scripts, dev: "vite" } }),
    );
    const sites = await listSitePackages(root);
    const demo = sites.find((site) => site.root === "demo");
    expect(demo?.scripts).toEqual({ dev: "vite" });
    expect(demo?.diagnostics).toHaveLength(100);
    expect(ListSitesResult.parse({ sites }).sites).toEqual(sites);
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
});

describe("declaredCollections on SitePackageInfo", () => {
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
    const single = await catalog.get({ rootPath: root }, "valid");
    expect(single?.declaredCollections).toBeUndefined();
  });
});
