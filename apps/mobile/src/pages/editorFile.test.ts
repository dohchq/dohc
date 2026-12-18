import { readFileSync } from "node:fs";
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

describe("the editor files", () => {
  it("are written again after a write fails, and nothing half-written is kept", async () => {
    const { editorHtmlUri } = await import("./editorFile");
    disk.failing = true;
    await expect(editorHtmlUri()).rejects.toThrow("No space left on device");
    expect([...disk.paths].filter((path) => path.startsWith("cache/editor-testver"))).toEqual([]);
    disk.failing = false;
    await expect(editorHtmlUri()).resolves.toMatch(/page\.html$/);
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
