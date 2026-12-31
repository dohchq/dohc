import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildHalfway } from "./build.mjs";

const { chromium } = createRequire(import.meta.url)("@playwright/test");

async function openCard(t) {
  const root = new URL("../../.agent-artifacts/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("halfway-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, hasTouch: true, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (line) => {
    if (line.type() === "error") errors.push(line.text());
  });
  page.on("request", (request) => {
    if (!request.url().startsWith("file:")) errors.push(request.url().slice(0, 50));
  });
  t.after(() => assert.deepEqual(errors, []));
  const path = join(dir, "start.html");
  await writeFile(path, buildHalfway());
  await page.goto(pathToFileURL(path).href);
  await page.locator("#time[aria-valuetext]").waitFor();
  async function save(name, file) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name }).click(),
    ]);
    const result = join(dir, file);
    await download.saveAs(result);
    return result;
  }
  return { page, save };
}

// The outer red edges must never travel, even inside a nested image.
async function stripes(page, color) {
  return page.evaluate((color) => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 600;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 900, 600);
    ctx.fillStyle = color;
    ctx.fillRect(248, 0, 404, 600);
    ctx.fillStyle = "yellow";
    ctx.fillRect(430, 280, 40, 40);
    return canvas.toDataURL().split(",")[1];
  }, color);
}

test("an offline reply prints both halves and passes on only the new crop", async (t) => {
  const { page, save } = await openCard(t);
  const original = await stripes(page, "blue");
  const privateName = "private-original.png";
  const privateTag = "location-must-stay-here";
  const file = page.locator("#file");
  await file.setInputFiles({
    name: privateName,
    mimeType: "image/png",
    buffer: Buffer.concat([Buffer.from(original, "base64"), Buffer.from(privateTag)]),
  });
  const note = "</script><b id=leak>tea? 🍵";
  await page.getByRole("textbox").fill(note);
  const invitation = await save("Save invitation", "first.html");
  const html = await readFile(invitation, "utf8");
  for (const secret of [privateName, privateTag, original, note]) assert.ok(!html.includes(secret));
  const portrait = await save("Keep a PNG", "with-jun.png");
  await checkPrint(page, portrait);

  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(pathToFileURL(invitation).href);
  await page.locator("#surface[role=button]").waitFor();
  assert.equal(await page.locator("#leak").count(), 0);
  assert.equal(await page.locator("#message").innerText(), note);
  assert.ok((await page.locator("canvas").getAttribute("aria-label")).includes(note));
  const first = await page.evaluate(async () => {
    const { image } = JSON.parse(document.getElementById("half").textContent);
    const img = new Image();
    img.src = image;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const bytes = ctx.getImageData(0, 0, img.width, img.height).data;
    const leaks = bytes.some(
      (channel, i) =>
        (i % 4 === 3 && channel !== 255) || (i % 4 === 0 && channel === 255 && bytes[i + 1] === 0),
    );
    return { image, size: [img.width, img.height], leaks };
  });
  assert.deepEqual(first.size, [1104, 1656]);
  assert.equal(first.leaks, false);
  assert.ok(!Buffer.from(first.image.split(",")[1], "base64").includes(privateTag));

  await page.evaluate(
    (source) => {
      const dataTransfer = new DataTransfer();
      const bytes = Uint8Array.from(atob(source), (ch) => ch.charCodeAt(0));
      dataTransfer.items.add(new File([bytes], "reply.png", { type: "image/png" }));
      document.dispatchEvent(new DragEvent("drop", { dataTransfer }));
    },
    await stripes(page, "lime"),
  );
  await page.getByRole("textbox").fill("On my way!");
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  const print = await save("Save our PNG", "pair.png");
  await checkPrint(page, print);
  const colors = await page
    .locator("canvas")
    .evaluate((canvas) =>
      [648, 1752].map((x) => [...canvas.getContext("2d").getImageData(x, 600, 1, 1).data]),
    );
  assert.deepEqual(colors, [
    [0, 0, 255, 255],
    [0, 255, 0, 255],
  ]);
  const onward = await save("Pass my half on", "second.html");
  const forwarded = await readFile(onward, "utf8");
  assert.ok(!forwarded.includes(first.image) && !forwarded.includes("tea?"));
  await page.goto(pathToFileURL(onward).href);
  await page.getByRole("button", { name: "Add a photo on the left" }).waitFor();
  assert.ok((await page.locator("canvas").getAttribute("aria-label")).includes("On my way!"));
});

async function checkPrint(page, path) {
  const matches = await page.locator("canvas").evaluate(
    async (preview, url) => {
      const png = new Image();
      png.src = url;
      await png.decode();
      if (png.width !== 2400 || png.height !== 1920) return false;
      const print = document.createElement("canvas");
      print.width = png.width;
      print.height = png.height;
      print.getContext("2d").drawImage(png, 0, 0);
      const pixels = (canvas) =>
        new Uint32Array(
          canvas.getContext("2d").getImageData(0, 0, png.width, png.height).data.buffer,
        );
      const expected = pixels(preview);
      return pixels(print).every((value, i) => value === expected[i]);
    },
    "data:image/png;base64," + (await readFile(path)).toString("base64"),
  );
  assert.ok(matches, "All printed pixels should match the on-screen card");
}

test("the time slider is keyboard accessible and a tap aligns the selected point", async (t) => {
  const { page } = await openCard(t);
  const slider = page.locator("#time");
  await slider.press("ArrowRight");
  assert.equal(await slider.inputValue(), "51");
  await slider.press("ArrowLeft");
  assert.equal(await slider.inputValue(), "50");

  const file = page.locator("#file");
  const image = { name: "cup.png", mimeType: "image/png" };
  await file.setInputFiles({
    ...image,
    buffer: Buffer.from(await stripes(page, "blue"), "base64"),
  });
  const surface = page.getByRole("group", { name: "Position your photo on the left" });
  await surface.tap();
  const rimColor = () =>
    page
      .locator("canvas")
      .evaluate((canvas) => [...canvas.getContext("2d").getImageData(1198, 744, 1, 1).data]);
  assert.deepEqual(await rimColor(), [255, 255, 0, 255]);
  await surface.press("Shift+ArrowLeft");
  assert.deepEqual(await rimColor(), [0, 0, 255, 255]);
  await surface.press("+");
  assert.ok(Number(await page.locator("#zoom").inputValue()) > 100);
  const before = await rimColor();
  await file.setInputFiles({ ...image, buffer: Buffer.from("<svg></svg>") });
  await page.getByRole("alert").waitFor();
  assert.deepEqual(await rimColor(), before);
  await page.getByRole("button", { name: "Remove" }).click();
  await slider.waitFor();
});
