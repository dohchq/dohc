import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({
  paths: new Set<string>(),
  failing: false,
  noFolder: false,
  downloads: 0,
  assets: new Map<
    number,
    {
      uri: string;
      localUri: string | null;
      downloaded: boolean;
      downloadAsync: () => Promise<void>;
    }
  >(),
}));

vi.mock("./editorAssets.generated", () => ({
  pageVersion: "testver",
  editorAssets: [
    { target: "page.html", module: 201 },
    { target: "page.js", module: 202 },
    { target: "inter-latin-wght-normal.woff2", module: 203 },
    { target: "inter-latin-ext-wght-normal.woff2", module: 204 },
    { target: "inter-vietnamese-wght-normal.woff2", module: 205 },
  ],
}));

vi.mock("expo-asset", () => ({
  Asset: {
    fromModule: (mod: number) => {
      let asset = disk.assets.get(mod);
      if (!asset) {
        asset = {
          uri: `bundle://asset-${mod}`,
          localUri: null,
          downloaded: false,
          async downloadAsync() {
            if (this.downloaded) return;
            disk.downloads += 1;
            const path = `file:///cache/ExponentAsset-${mod}`;
            disk.paths.add(path);
            this.localUri = path;
            this.downloaded = true;
          },
        };
        disk.assets.set(mod, asset);
      }
      return asset;
    },
  },
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    constructor(parent: { uri: string } | string, name: string) {
      this.uri = `${typeof parent === "string" ? parent : parent.uri}/${name}`;
    }
    get exists() {
      return disk.paths.has(this.uri);
    }
    create() {
      if (disk.noFolder) throw new Error("No space left on device");
      disk.paths.add(this.uri);
    }
    delete() {
      for (const path of [...disk.paths]) if (path.startsWith(this.uri)) disk.paths.delete(path);
    }
  }
  class File {
    readonly uri: string;
    constructor(parent: { uri: string } | string, name?: string) {
      this.uri =
        name === undefined
          ? String(parent)
          : `${typeof parent === "string" ? parent : parent.uri}/${name}`;
    }
    get exists() {
      return disk.paths.has(this.uri);
    }
    async copy(destination: File) {
      if (!disk.paths.has(this.uri)) throw new Error(`Missing source ${this.uri}`);
      if (disk.failing) {
        disk.paths.add(destination.uri);
        throw new Error("No space left on device");
      }
      disk.paths.add(destination.uri);
    }
  }
  return { Directory, File, Paths: { cache: "cache" } };
});

beforeEach(() => {
  disk.paths.clear();
  disk.failing = false;
  disk.noFolder = false;
  disk.downloads = 0;
  disk.assets.clear();
  vi.resetModules();
});

describe("a write that ran out of space", () => {
  it("is told apart from other failures by the system's message", async () => {
    const { isOutOfSpace } = await import("./editorFile");
    expect(
      isOutOfSpace(
        new Error("The file “page.js” couldn’t be saved because there isn’t enough space."),
      ),
    ).toBe(true);
    expect(isOutOfSpace(new Error("No space left on device"))).toBe(true);
    expect(
      isOutOfSpace(
        new Error("The file “page.js” couldn’t be saved because you don’t have permission."),
      ),
    ).toBe(false);
    expect(isOutOfSpace("unknown")).toBe(false);
  });
});

describe("the editor files", () => {
  it("are written again after a write fails, and nothing half-written is kept", async () => {
    const { editorHtmlUri } = await import("./editorFile");
    disk.failing = true;
    await expect(editorHtmlUri()).rejects.toThrow("No space left on device");
    expect([...disk.paths].filter((path) => path.startsWith("cache/editor-testver"))).toEqual([]);
    disk.failing = false;
    await expect(editorHtmlUri()).resolves.toMatch(/page\.html$/);
  });

  it("are copied again when the OS cleared both the editor folder and expo-asset's copies", async () => {
    const { cachedEditorHtmlUri, editorFontFiles, editorHtmlUri } = await import("./editorFile");
    expect(cachedEditorHtmlUri()).toBeNull();
    await expect(editorHtmlUri()).resolves.toBe("cache/editor-testver/page.html");
    expect(cachedEditorHtmlUri()).toBe("cache/editor-testver/page.html");
    expect(disk.downloads).toBe(5);
    disk.paths.clear();
    expect(cachedEditorHtmlUri()).toBeNull();
    await expect(editorHtmlUri()).resolves.toBe("cache/editor-testver/page.html");
    expect(disk.downloads).toBe(10);
    expect(editorFontFiles.map((font) => font.uri)).toEqual([
      "cache/editor-testver/inter-latin-wght-normal.woff2",
      "cache/editor-testver/inter-latin-ext-wght-normal.woff2",
      "cache/editor-testver/inter-vietnamese-wght-normal.woff2",
    ]);
    expect([...disk.paths].some((path) => path.endsWith("page.js"))).toBe(true);
    for (const name of [
      "inter-latin-wght-normal.woff2",
      "inter-latin-ext-wght-normal.woff2",
      "inter-vietnamese-wght-normal.woff2",
    ]) {
      expect(
        [...disk.paths].some((path) => path.endsWith(name)),
        name,
      ).toBe(true);
    }
  });

  it("share one copy between callers at the same moment", async () => {
    const { editorHtmlUri } = await import("./editorFile");
    const first = editorHtmlUri();
    expect(editorHtmlUri()).toBe(first);
    await first;
    expect(disk.downloads).toBe(5);
  });

  it("are written again after the folder itself can't be made", async () => {
    const { editorHtmlUri } = await import("./editorFile");
    disk.noFolder = true;
    await expect(editorHtmlUri()).rejects.toThrow("No space left on device");
    disk.noFolder = false;
    await expect(editorHtmlUri()).resolves.toMatch(/page\.html$/);
  });
});

const assetsDir = resolve(import.meta.dirname, "../../assets/editor");

describe("the page's typeface", () => {
  it("declares the desktop's Inter faces for the Latin-script subsets, and no others", () => {
    const pageHtml = readFileSync(resolve(assetsDir, "index.html"), "utf8");
    const css = readFileSync(
      createRequire(import.meta.url).resolve("@fontsource-variable/inter/index.css"),
      "utf8",
    );
    const range = (subset: string) =>
      css.match(
        new RegExp(`/\\* inter-${subset}-wght-normal \\*/[^}]*unicode-range: ([^;]*);`),
      )?.[1];
    expect(
      readdirSync(assetsDir)
        .filter((name) => name.endsWith(".woff2"))
        .sort(),
    ).toEqual([
      "inter-latin-ext-wght-normal.woff2",
      "inter-latin-wght-normal.woff2",
      "inter-vietnamese-wght-normal.woff2",
    ]);
    for (const subset of ["latin", "latin-ext", "vietnamese"]) {
      expect(pageHtml).toContain(`url(inter-${subset}-wght-normal.woff2)`);
      expect(pageHtml).toContain(`unicode-range: ${range(subset) ?? "missing"};`);
    }
    expect(pageHtml).not.toMatch(/inter-(cyrillic|greek)/);
    expect(pageHtml).toContain('font: 1rem/1.6 "Inter Variable", -apple-system');
  });
});

describe("the editor's generated module", () => {
  it("only names the native assets, so the page never enters the JavaScript bundle", () => {
    const text = readFileSync(resolve(import.meta.dirname, "editorAssets.generated.ts"), "utf8");
    expect(text.length).toBeLessThan(4_096);
    for (const file of [
      "index.html",
      "bundle.editorjs",
      "inter-latin-wght-normal.woff2",
      "inter-latin-ext-wght-normal.woff2",
      "inter-vietnamese-wght-normal.woff2",
    ])
      expect(text).toContain(`require("../../assets/editor/${file}")`);
  });
});
