import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({
  paths: new Set<string>(),
  failing: false,
  noFolder: false,
  failTarget: null as string | null,
  gate: null as Promise<void> | null,
  started: 0,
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

vi.mock("./sketchAssets.generated", () => ({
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
            disk.started += 1;
            if (disk.gate) await disk.gate;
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
      if (disk.failing || (disk.failTarget && destination.uri.endsWith(disk.failTarget))) {
        disk.paths.add(destination.uri);
        throw new Error("No space left on device");
      }
      await Promise.resolve();
      disk.paths.add(destination.uri);
    }
    async write() {
      disk.paths.add(this.uri);
    }
  }
  return { Directory, File, Paths: { cache: "cache" } };
});

beforeEach(() => {
  disk.paths.clear();
  disk.failing = false;
  disk.noFolder = false;
  disk.failTarget = null;
  disk.gate = null;
  disk.started = 0;
  disk.downloads = 0;
  disk.assets.clear();
  vi.resetModules();
});

describe("sketch static native asset loader", () => {
  it("copies static Excalidraw assets on demand into cache and cleans up on out-of-space", async () => {
    const { sketchHtmlUri } = await import("./sketchFile");
    disk.failing = true;
    await expect(sketchHtmlUri()).rejects.toThrow("No space left on device");
    expect([...disk.paths].filter((p) => p.startsWith("cache/sketch-testver"))).toEqual([]);

    disk.failing = false;
    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.paths.has("cache/sketch-testver/sketch.js")).toBe(true);
    expect(disk.paths.has("cache/sketch-testver/fonts/Excalifont-Regular.woff2")).toBe(true);
  });

  it("re-populates static assets even when the OS evicts both the sketch folder and Expo Asset cache files", async () => {
    const { cachedSketchHtmlUri, sketchHtmlUri } = await import("./sketchFile");
    expect(cachedSketchHtmlUri()).toBeNull();
    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(cachedSketchHtmlUri()).toBe("cache/sketch-testver/sketch.html");
    expect(disk.downloads).toBe(3);

    // Simulating Android purging the entire cache dir while the app process stays alive.
    disk.paths.clear();
    expect(cachedSketchHtmlUri()).toBeNull();
    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.downloads).toBe(6);
    expect(disk.paths.has("cache/sketch-testver/sketch.js")).toBe(true);
  });

  it("wipes an interrupted copy without `.ready` and repairs a single OS-evicted asset", async () => {
    const { cachedSketchHtmlUri, sketchHtmlUri } = await import("./sketchFile");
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

  it("copies every asset at once", async () => {
    const { sketchHtmlUri } = await import("./sketchFile");
    let release = () => {};
    disk.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const uri = sketchHtmlUri();
    await vi.waitFor(() => expect(disk.started).toBe(3));
    expect(disk.downloads).toBe(0);
    expect(disk.paths.has("cache/sketch-testver/fonts")).toBe(true);
    release();
    await expect(uri).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.downloads).toBe(3);
    expect(disk.paths.has("cache/sketch-testver/.ready")).toBe(true);
  });

  it("clears the folder after every copy settles when one asset fails", async () => {
    const { cachedSketchHtmlUri, sketchHtmlUri } = await import("./sketchFile");
    disk.failTarget = "sketch.js";
    await expect(sketchHtmlUri()).rejects.toThrow("No space left on device");
    expect(disk.downloads).toBe(3);
    expect([...disk.paths].filter((p) => p.startsWith("cache/sketch-testver"))).toEqual([]);
    expect(cachedSketchHtmlUri()).toBeNull();

    disk.failTarget = null;
    await expect(sketchHtmlUri()).resolves.toBe("cache/sketch-testver/sketch.html");
    expect(disk.paths.has("cache/sketch-testver/.ready")).toBe(true);
  });

  it("never inlines Excalidraw JS/CSS/fonts into the generated Hermes module", () => {
    const manifestPath = resolve(import.meta.dirname, "sketchAssets.generated.ts");
    if (!existsSync(manifestPath)) return;
    const text = readFileSync(manifestPath, "utf8");
    expect(text.length).toBeLessThan(8_192);
    expect(text).toContain("require(");
    expect(text).not.toContain("data:font");
    expect(text).not.toContain("data:application");
  });

  it("sets an absolute EXCALIDRAW_ASSET_PATH under file:// so fonts load without location.origin", () => {
    const htmlPath = resolve(import.meta.dirname, "../../assets/sketch/index.html");
    const builderPath = resolve(import.meta.dirname, "../../scripts/build-sketch.mjs");
    expect(readFileSync(builderPath, "utf8")).toContain(
      'window.EXCALIDRAW_ASSET_PATH=new URL("./",location.href).href;',
    );
    if (existsSync(htmlPath)) {
      expect(readFileSync(htmlPath, "utf8")).toContain(
        'window.EXCALIDRAW_ASSET_PATH=new URL("./",location.href).href;',
      );
    }
    const base = new URL("./", "file:///var/cache/sketch-v1/sketch.html").href;
    expect(base).toBe("file:///var/cache/sketch-v1/");
    expect(new URL("fonts/Assistant/Assistant-Regular.woff2", base).href).toBe(
      "file:///var/cache/sketch-v1/fonts/Assistant/Assistant-Regular.woff2",
    );
  });
});
