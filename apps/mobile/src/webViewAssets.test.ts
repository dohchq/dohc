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

vi.mock("./pages/editorAssets.generated", () => ({
  pageVersion: "testver",
  editorAssets: disk.editorAssets,
}));

vi.mock("./sketches/sketchAssets.generated", () => ({
  sketchVersion: "testver",
  sketchAssets: [
    { target: "sketch.html", module: 101 },
    { target: "sketch.js", module: 102 },
    { target: "fonts/Excalifont-Regular.woff2", module: 103 },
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
    delete() {
      disk.paths.delete(this.uri);
    }
    async copy(destination: File) {
      const root = destination.uri.split("/").slice(0, 2).join("/");
      expect(disk.paths.has(root + "/.ready")).toBe(false);
      await Promise.resolve();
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
  disk.downloads = 0;
  disk.assets.clear();
  vi.resetModules();
});

describe("the editor files", () => {
  it("never opens files left by a copy that did not finish", async () => {
    const { cachedEditorHtmlUri, editorHtmlUri } = await import("./pages/editorFile");
    const { editorAssets } = disk;
    disk.paths.add("cache/editor-testver");
    for (const entry of editorAssets) disk.paths.add("cache/editor-testver/" + entry.target);
    expect(cachedEditorHtmlUri()).toBeNull();
    await editorHtmlUri();
    expect(disk.assets.size).toBe(editorAssets.length);
    expect(cachedEditorHtmlUri()).toBe("cache/editor-testver/page.html");
  });

  it("are written again after a write fails, and nothing half-written is kept", async () => {
    const { editorHtmlUri } = await import("./pages/editorFile");
    disk.failing = true;
    await expect(editorHtmlUri()).rejects.toThrow("No space left on device");
    expect([...disk.paths].filter((path) => path.startsWith("cache/editor-testver"))).toEqual([]);
    disk.failing = false;
    await expect(editorHtmlUri()).resolves.toMatch(/page\.html$/);
  });
});

describe("sketch static native asset loader", () => {
  it("wipes an interrupted copy without `.ready` and repairs a single OS-evicted asset", async () => {
    const { cachedSketchHtmlUri, sketchHtmlUri } = await import("./sketches/sketchFile");
    disk.paths.add("cache/sketch-testver");
    disk.paths.add("cache/sketch-testver/sketch.html");
    disk.paths.add("cache/sketch-testver/sketch.js");
    disk.paths.add("cache/sketch-testver/fonts/Excalifont-Regular.woff2");
    // Every file without the marker is a copy that never finished and may hold truncated assets.
    expect(cachedSketchHtmlUri()).toBeNull();

    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.paths.has("cache/sketch-testver/.ready")).toBe(true);
    expect(disk.downloads).toBe(3);
    expect(cachedSketchHtmlUri()).toBe("cache/sketch-testver/sketch.html");

    // Partial OS cache eviction (oldest file deleted while `.ready` survives) is detected and repaired.
    disk.paths.delete("cache/sketch-testver/sketch.js");
    expect(cachedSketchHtmlUri()).toBeNull();
    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.paths.has("cache/sketch-testver/sketch.js")).toBe(true);
    expect(cachedSketchHtmlUri()).toBe("cache/sketch-testver/sketch.html");
    // Only the evicted file had to be re-copied; the cached expo-asset copy was reused without re-downloading.
    expect(disk.downloads).toBe(3);
  });
});
