import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  basicLatinExcalifont,
  excalidrawFontAssets,
  excalidrawFontsSource,
  withoutExcalidrawCdnFallback,
} from "../electron.vite.config";
import { CANVAS_HAND_FONT_FILE, registerCanvasHand } from "./renderer/excalidrawFonts";

async function excalidrawBundle(): Promise<string> {
  const directory = dirname(excalidrawFontsSource);
  const scripts = (await readdir(directory)).filter((name) => name.endsWith(".js"));
  const sources = await Promise.all(scripts.map((name) => readFile(join(directory, name), "utf8")));
  return sources.join("\n");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Excalidraw fonts in the renderer", () => {
  it("drops the CDN Excalidraw adds after the asset path", async () => {
    const bundle = await excalidrawBundle();
    expect(bundle).toContain("https://esm.sh/");
    expect(withoutExcalidrawCdnFallback(bundle)).not.toMatch(
      /\.push\(new URL\([^()]*ASSETS_FALLBACK_URL\)\)/u,
    );
    expect(() => withoutExcalidrawCdnFallback("urls.push(new URL(path, base));")).toThrow();
  });

  it("serves the installed basic Latin Excalifont as the canvas hand", async () => {
    const assets = await excalidrawFontAssets();
    const hand = assets.find((asset) => asset.fileName === CANVAS_HAND_FONT_FILE);
    expect(hand?.source).toMatch(/[\\/]Excalifont[\\/]Excalifont-Regular-\w+\.woff2$/u);
    expect((await readFile(hand!.source)).byteLength).toBeGreaterThan(1000);
  });

  it("fails the build when the package stops naming one basic Latin Excalifont", () => {
    const face = (name: string, range: string) =>
      `var ${name}="./fonts/Excalifont/Excalifont-Regular-${name}.woff2";` +
      `[{uri:${name},descriptors:{unicodeRange:"${range}"}}];`;
    expect(basicLatinExcalifont(face("a", "U+20-7e,U+a0-a3") + face("b", "U+400-45f"))).toBe(
      "Excalifont/Excalifont-Regular-a.woff2",
    );
    expect(() => basicLatinExcalifont(face("b", "U+400-45f"))).toThrow(/found 0/u);
    expect(() => basicLatinExcalifont(face("a", "U+20-7e") + face("c", "U+20-7e"))).toThrow(
      /found 2/u,
    );
  });

  it("adds the canvas hand face and removes it on cleanup", () => {
    const fonts = new Set<unknown>();
    const load = vi.fn(() => Promise.resolve());
    class FakeFontFace {
      load = load;
      constructor(
        readonly family: string,
        readonly source: string,
      ) {}
    }
    vi.stubGlobal("FontFace", FakeFontFace);
    vi.stubGlobal("document", { fonts });
    vi.stubGlobal("window", { location: { href: "file:///app/renderer/index.html" } });

    const remove = registerCanvasHand();
    const [face] = [...fonts] as FakeFontFace[];
    expect(face?.family).toBe("CanvasHand");
    expect(face?.source).toBe(`url("file:///app/renderer/${CANVAS_HAND_FONT_FILE}")`);
    expect(load).toHaveBeenCalledOnce();
    remove();
    expect(fonts.size).toBe(0);
  });

  it("does nothing where FontFace is missing", () => {
    vi.stubGlobal("FontFace", undefined);
    expect(() => registerCanvasHand()()).not.toThrow();
  });
});
