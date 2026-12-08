#!/usr/bin/env node
// Draws Workshop Island's opening scene with the island's own draw(), one image pixel per world pixel, into
// src/renderer/assets/workshop-island-poster.png. Play shows it while the island opens. Run it again whenever the
// island's art, world or opening changes: `node apps/desktop/scripts/workshop-island-poster.mjs`.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const island = join(desktop, "..", "..", "examples", "workshop-island");
const out = join(desktop, "src", "renderer", "assets", "workshop-island-poster.png");

const entry = `
import worldJson from "./world.json";
import { HEIGHT, TILE, WIDTH } from "./game/map.ts";
import { openingScene } from "./game/opening.ts";
import { draw } from "./game/render.ts";
import { parseWorld } from "./game/world.ts";
const canvas = document.createElement("canvas");
canvas.width = WIDTH * TILE;
canvas.height = HEIGHT * TILE;
draw(canvas.getContext("2d"), openingScene(parseWorld(JSON.stringify(worldJson))));
window.poster = canvas.toDataURL("image/png");
`;
const bundle = await build({
  stdin: { contents: entry, resolveDir: island, loader: "ts" },
  bundle: true,
  write: false,
  format: "iife",
  logLevel: "error",
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent("<!doctype html><body></body>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const url = await page.evaluate(() => window.poster);
  writeFileSync(out, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  console.log(`Wrote ${out}`);
} finally {
  await browser.close();
}
