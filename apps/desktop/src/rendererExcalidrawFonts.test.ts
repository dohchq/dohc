import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
// @ts-expect-error jsdom ships no types.
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  excalidrawFontsSource,
  withExcalidrawKeysInDialogs,
  withoutExcalidrawCdnFallback,
} from "../electron.vite.config";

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
});

describe("Excalidraw keys in the renderer", () => {
  it("lets Delete and arrows reach a drawing inside a dialog, but not one behind it", async () => {
    const [, selector] = withExcalidrawKeysInDialogs(await excalidrawBundle()).match(
      /closest\?\.\('(\[aria-modal="true"\][^']*)'\)/u,
    )!;
    const { document }: Window = new JSDOM(`
      <div aria-modal="true"><canvas class="excalidraw__canvas interactive"></canvas></div>
      <div aria-modal="true"><input /></div>`).window;
    expect(document.querySelector("canvas")!.closest(selector!)).toBeNull();
    expect(document.querySelector("input")!.closest(selector!)).not.toBeNull();
    expect(() => withExcalidrawKeysInDialogs("")).toThrow();
  });
});
