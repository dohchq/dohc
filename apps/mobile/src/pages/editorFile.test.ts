import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({
  paths: new Set<string>(),
  editorAssets: [
    { target: "page.html", module: 201 },
    { target: "page.js", module: 202 },
    { target: "inter-latin-wght-normal.woff2", module: 203 },
    { target: "inter-latin-ext-wght-normal.woff2", module: 204 },
    { target: "inter-vietnamese-wght-normal.woff2", module: 205 },
  ],
  failing: false,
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
  editorAssets: disk.editorAssets,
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
    async write() {
      disk.paths.add(this.uri);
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
  disk.assets.clear();
  vi.resetModules();
});

describe("the editor files", () => {
  it("never opens files left by a copy that did not finish", async () => {
    const { cachedEditorHtmlUri, editorHtmlUri } = await import("./editorFile");
    const { editorAssets } = disk;
    disk.paths.add("cache/editor-testver");
    for (const entry of editorAssets) disk.paths.add("cache/editor-testver/" + entry.target);
    expect(cachedEditorHtmlUri()).toBeNull();
    await editorHtmlUri();
    expect(disk.assets.size).toBe(editorAssets.length);
    expect(cachedEditorHtmlUri()).toBe("cache/editor-testver/page.html");
  });

  it("are written again after a write fails, and nothing half-written is kept", async () => {
    const { editorHtmlUri } = await import("./editorFile");
    disk.failing = true;
    await expect(editorHtmlUri()).rejects.toThrow("No space left on device");
    expect([...disk.paths].filter((path) => path.startsWith("cache/editor-testver"))).toEqual([]);
    disk.failing = false;
    await expect(editorHtmlUri()).resolves.toMatch(/page\.html$/);
  });
});
