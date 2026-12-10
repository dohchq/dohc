import { describe, expect, it } from "vitest";
import {
  detectSitePackageManager,
  discoverSites,
  parseDohcSiteConfig,
  presentBuildOutput,
} from "./sites";

describe("site package derived facts", () => {
  const base = {
    buildOutputs: ["dist"],
    scripts: {},
    configuredScripts: {},
  };

  it("finds present build output for root and nested sites", () => {
    expect(
      presentBuildOutput({
        ...base,
        root: ".",
        sourceFiles: ["dist/index.html"],
      }),
    ).toBe("dist");
    expect(
      presentBuildOutput({
        ...base,
        root: "sites/report",
        sourceFiles: ["sites/report/dist/index.html"],
      }),
    ).toBe("dist");
  });
});

describe("discoverSites", () => {
  it("detects a declared app without other web signals", () => {
    expect(
      discoverSites([{ path: "declared/dohc.json", body: '{"version":1,"type":"app"}' }]),
    ).toMatchObject([
      { root: "declared", kind: "configured", confidence: "high", diagnostics: [] },
    ]);
  });

  it("discovers a plain static website from index.html", () => {
    expect(
      discoverSites([
        "report/index.html",
        "report/styles.css",
        "report/script.js",
        "notes/today.md",
      ]),
    ).toEqual([
      {
        root: "report",
        title: "report",
        kind: "static",
        confidence: "high",
        entry: "index.html",
        scripts: {},
        buildOutputs: [],
        diagnostics: [],
      },
    ]);
  });

  it("discovers package websites from scripts, dependencies, and lockfiles", () => {
    const [site] = discoverSites([
      {
        path: "client-dashboard/package.json",
        body: JSON.stringify({
          name: "@acme/client-dashboard",
          scripts: {
            predev: "node verify-host.mjs",
            dev: "vite --host 127.0.0.1",
            postdev: "node announce-ready.mjs",
            build: "vite build",
            preview: "vite preview",
          },
          dependencies: { "@vitejs/plugin-react": "^5.0.0", react: "^19.0.0" },
        }),
      },
      "client-dashboard/pnpm-lock.yaml",
      "client-dashboard/src/App.tsx",
    ]);

    expect(site).toMatchObject({
      root: "client-dashboard",
      title: "client-dashboard",
      kind: "package",
      confidence: "medium",
      packageManager: "pnpm",
      scripts: {
        predev: "node verify-host.mjs",
        dev: "vite --host 127.0.0.1",
        postdev: "node announce-ready.mjs",
        build: "vite build",
      },
      diagnostics: [],
    });
  });

  it("prefers dohc.json title, commands, entry, and build output when present", () => {
    const [site] = discoverSites([
      {
        path: "research/site/dohc.json",
        body: JSON.stringify({
          type: "app",
          title: "Research Portal",
          preview: { mode: "dev", command: "pnpm dev", entry: "./index.html" },
          build: { command: "pnpm build", output: "public/./dist" },
        }),
      },
      {
        path: "research/site/package.json",
        body: JSON.stringify({
          name: "less-good-title",
          scripts: { dev: "vite", build: "vite build" },
          devDependencies: { vite: "^7.0.0" },
        }),
      },
      "research/site/bun.lockb",
      "research/site/index.html",
    ]);

    expect(site).toMatchObject({
      root: "research/site",
      title: "Research Portal",
      kind: "configured",
      confidence: "high",
      entry: "index.html",
      packageManager: "bun",
      configPath: "research/site/dohc.json",
      scripts: { dev: "pnpm dev", build: "pnpm build" },
      configuredPreviewMode: "dev",
      configuredBuildOutput: "public/dist",
      buildOutputs: [],
      diagnostics: [],
    });
  });

  it("ignores workspace internals, package caches, and build cache internals", () => {
    expect(
      discoverSites([
        ".dohc/cache/sites/hidden/index.html",
        "node_modules/demo/index.html",
        ".git/worktrees/site/index.html",
        "pkg/.yarn/cache/example/index.html",
        "pkg/.next/cache/index.html",
        "pkg/.next. /cache. /index.html",
      ]),
    ).toEqual([]);
  });

  it("ignores site paths with Windows-aliased traversal segments", () => {
    expect(discoverSites(["evil/.. /index.html", "evil/... /index.html"])).toEqual([]);
  });

  it("does not let an over-length configured title escape as the site's own title", () => {
    const longTitle = "x".repeat(250);
    const [site] = discoverSites([
      { path: "long/dohc.json", body: JSON.stringify({ type: "app", title: longTitle }) },
      "long/index.html",
    ]);

    expect(site?.title).toHaveLength(200);
    expect(site?.title).toBe(longTitle.slice(0, 200));
    expect(site?.diagnostics).toEqual([expect.objectContaining({ code: "title-too-long" })]);
  });
});

describe("parseDohcSiteConfig", () => {
  it("refuses a newer version before applying configuration", () => {
    const parsed = parseDohcSiteConfig(
      '{"version":2,"type":"app","preview":{"command":"run-new-format"}}',
      "trip/dohc.json",
    );
    expect(parsed.config).toBeUndefined();
    expect(parsed.diagnostics).toEqual([
      {
        path: "trip/dohc.json",
        severity: "error",
        code: "unsupported-version",
        message: "trip/dohc.json uses a newer version. Update dohc to read this file.",
      },
    ]);
  });

  it("reads an app's icon, and rejects malicious, non-emoji, or multi-emoji values", () => {
    for (const valid of [" 🎟️ ", "✈️", "👨‍👩‍👧‍👦", "1️⃣", "🇯🇵"]) {
      expect(parseDohcSiteConfig(JSON.stringify({ icon: valid }))).toEqual({
        config: { icon: valid.trim() },
        diagnostics: [],
        declaredType: undefined,
      });
    }
    for (const icon of [
      "",
      7,
      "x".repeat(65),
      "plane",
      "https://evil.example/icon.png",
      "data:image/svg+xml,<svg/>",
      "javascript:alert(1)",
      "<svg onload=alert(1)>",
      "../secret.png",
      "🚀🔥",
      "🚀 launch",
      "🚀\u0301",
      "Д\u20E3",
      "🇺",
      "\u202E🚀",
    ]) {
      const parsed = parseDohcSiteConfig(JSON.stringify({ icon }));
      expect(parsed.config, JSON.stringify(icon)).toEqual({});
      expect(parsed.diagnostics.map((d) => d.code)).toEqual(["invalid-icon"]);
    }
  });

  it("truncates a title over the 200-character contract limit and carries a diagnostic", () => {
    const longTitle = "x".repeat(250);
    const parsed = parseDohcSiteConfig(
      JSON.stringify({ title: longTitle }),
      "long-title/dohc.json",
    );

    expect(parsed.config?.title).toHaveLength(200);
    expect(parsed.config?.title).toBe(longTitle.slice(0, 200));
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({
        path: "long-title/dohc.json",
        severity: "warning",
        code: "title-too-long",
        message: expect.stringContaining("200"),
      }),
    ]);
  });
});

describe("package helpers", () => {
  it("detects package managers from lockfiles before package metadata", () => {
    expect(detectSitePackageManager(new Set(["yarn.lock"]), { packageManager: "npm@10.0.0" })).toBe(
      "yarn",
    );
    expect(detectSitePackageManager(new Set(), { packageManager: "pnpm@10.0.0" })).toBe("pnpm");
  });
});
