#!/usr/bin/env node
// Draws Workshop Island's opening scene with the island's own draw(), one image pixel per world pixel, into
// src/renderer/assets/workshop-island-poster.png. Play shows it while the island opens. Run it again whenever the
// island's art, world or opening changes: `node apps/desktop/scripts/workshop-island-poster.mjs`.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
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
const context = canvas.getContext("2d");
draw(context, context, openingScene(parseWorld(JSON.stringify(worldJson))));
window.poster = [canvas.width, Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data)];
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
  writeFileSync(out, png(...(await page.evaluate(() => window.poster))));
  console.log(`Wrote ${out}`);
} finally {
  await browser.close();
}

// The scene has a few thousand colors, too many for a palette. Opaque RGB rows with no filter compress smallest.
function png(width, rgba) {
  const height = rgba.length / 4 / width;
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let pixel = 0; pixel < width * height; pixel++)
    for (let channel = 0; channel < 3; channel++)
      rows[Math.floor(pixel / width) + 1 + pixel * 3 + channel] = rgba[pixel * 4 + channel];
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    const check = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
