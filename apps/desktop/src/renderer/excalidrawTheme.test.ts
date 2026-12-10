import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio as contrast, readableAccent } from "./accentColor";

const theme = readFileSync(new URL("./excalidrawTheme.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const dist = dirname(createRequire(import.meta.url).resolve("@excalidraw/excalidraw"));
const excalidrawCss = readFileSync(join(dist, "index.css"), "utf8");

const block = (selector: string) => {
  const start = theme.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return theme.slice(start, theme.indexOf("\n}", start));
};
const declarations = (css: string) =>
  new Map(
    [...css.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [
      name!,
      value!.trim(),
    ]),
  );

const channels = (hex: string) =>
  [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16));
const hexOf = (rgb: number[]) =>
  `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
const clip = (channel: number) => Math.min(255, Math.max(0, Math.round(channel)));

// The dark selection's channels for an accent, before Chromium clips them.
function drawnFor(accent: string): number[] {
  const formula = declarations(block(':root[data-theme="dark"] .excalidraw')).get(
    "--color-selection",
  )!;
  const [r, g, b] = channels(accent);
  const values = { r: r!, g: g!, b: b! };
  return [...formula.matchAll(/calc\(\(([^)]+)\) \/ ([\d.]+)\)/g)].map(([, sum, divisor]) => {
    const terms = [...sum!.matchAll(/([+-])?\s*([\d.]+)(?: \* ([rgb]))?/g)].map(
      ([, sign, factor, channel]) =>
        (sign === "-" ? -1 : 1) * Number(factor) * (channel ? values[channel as "r"] : 1),
    );
    return terms.reduce((total, term) => total + term, 0) / Number(divisor);
  });
}

// What the dark canvas shows for drawn channels: invert(93%), then
// hue-rotate(180deg), per sRGB channel.
function shown(drawn: number[]): number[] {
  const inverted = drawn.map((channel) => 0.93 * 255 - 0.86 * channel);
  const rotate = [
    [-0.574, 1.43, 0.144],
    [0.426, 0.43, 0.144],
    [0.426, 1.43, -0.856],
  ];
  return rotate.map((row) =>
    row.reduce((total, factor, index) => total + factor * inverted[index]!, 0),
  );
}

describe("Excalidraw's chrome in dohc's tokens", () => {
  // Excalidraw ignores a variable it does not read, so a rename upstream
  // would quietly bring its lavender back.
  it("sets only variables and classes that Excalidraw declares", () => {
    const names = [...declarations(theme).keys()];
    expect(names.length).toBeGreaterThan(0);
    const classes = [...theme.matchAll(/\.([A-Za-z][\w-]*)/g)].map(([, name]) => name!);
    expect(names.filter((name) => !excalidrawCss.includes(`${name}:`))).toEqual([]);
    expect(classes.filter((name) => !excalidrawCss.includes(`.${name}`))).toEqual([]);
  });

  it("keeps a saturated custom accent's selection visible on the dark canvas", () => {
    const canvas = hexOf(shown([255, 255, 255]).map(clip));
    for (const chosen of [
      "#ff0000",
      "#00ff00",
      "#0000ff",
      "#00ffff",
      "#ff00ff",
      "#ffff00",
      "#ffffff",
    ]) {
      const accent = readableAccent(chosen, "dark");
      const selection = hexOf(shown(drawnFor(accent).map(clip)).map(clip));
      expect(contrast(selection, canvas), `${chosen} shown as ${selection}`).toBeGreaterThanOrEqual(
        3,
      );
    }
  });
});
