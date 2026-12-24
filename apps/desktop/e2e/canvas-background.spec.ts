import { expect, test } from "@playwright/test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

// A page that reaches for what a background must not have. It reports to the
// window: Playwright reading inside the frame would count as a person's press,
// which lets the page take focus.
const page = (words: string, script = "") => `<!doctype html>
<style>body{margin:0;background:#246}</style>
<p>${words}</p><input>
<script>
  let presses = 0;
  // A frame the page adds is silent too.
  const inner = document.createElement("iframe");
  inner.srcdoc = "<script>const sound = new AudioContext(); sound.resume();" +
    "setTimeout(() => parent.postMessage(sound.state, '*'), 500)<\\/script>";
  document.body.append(inner);
  let sound;
  addEventListener("message", (event) => { sound = event.data; say(); });
  const say = () => parent.postMessage({ words: ${JSON.stringify(words)}, sound, presses }, "*");
  addEventListener("pointerdown", () => { presses++; say(); });
  setInterval(() => { window.focus(); document.querySelector("input").focus(); }, 20);
  say();
  ${script}
</script>`;
const picture = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#357"/></svg>`;

test("@canvas-background a background written to the canvas folder runs behind widgets without taking input", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const window = desktop.page;
    const button = (name: string) => window.getByRole("button", { name, exact: true });
    const item = (name: string) => window.getByRole("menuitem", { name });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    const canvas = window.locator("[data-current-canvas]");
    await expect(canvas.locator(".cv-stage")).toBeVisible();
    const folder = `canvas-${await canvas.getAttribute("data-current-canvas")}`;
    const write = (name: string, text: string) =>
      writeFile(join(workspace.rootPath, folder, name), text);
    await window.evaluate(() => {
      const heard = { last: null as unknown };
      Object.assign(globalThis, { heard });
      addEventListener("message", (event) => (heard.last = event.data));
    });
    const said = () =>
      window.evaluate(() => (globalThis as unknown as { heard: { last: unknown } }).heard.last);

    await write("canvas.background.svg", picture);
    const still = canvas.locator(".cv-backdrop img");
    await expect
      .poll(() => still.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);
    await write("canvas.background.html", page("Waves"));
    await expect.poll(said).toMatchObject({ words: "Waves", sound: "suspended", presses: 0 });

    // Typing stays in the note while the page asks for focus.
    await button("Add").hover();
    await window.getByLabel("Quick add").getByRole("button", { name: "Note", exact: true }).click();
    const editor = canvas.getByTestId("markdown-editor");
    await expect(editor).toBeFocused();
    await window.keyboard.type("Buy paper, ink and tape for the fair", { delay: 25 });
    await expect(editor).toContainText("Buy paper, ink and tape for the fair");
    const stage = (await canvas.locator(".cv-stage").boundingBox())!;
    await window.mouse.click(stage.x + 30, stage.y + stage.height * 0.6);
    await write("canvas.background.html", page("Stars"));
    await expect.poll(said).toMatchObject({ words: "Stars", presses: 0 });

    // Less motion shows the picture, held still, instead of the page.
    const live = canvas.locator(".cv-backdrop iframe");
    await window.emulateMedia({ reducedMotion: "reduce" });
    await expect(live).toHaveCount(0);
    await expect(canvas.locator(".cv-backdrop canvas")).toBeVisible();
    await window.emulateMedia({ reducedMotion: "no-preference" });
    await expect(live).toBeVisible();

    // A copy of the canvas gets its own copy of the background.
    await button("Workspace menu").click();
    await item("Duplicate layout").click();
    await expect(canvas).not.toHaveAttribute("data-current-canvas", folder.slice("canvas-".length));
    const copy = `canvas-${await canvas.getAttribute("data-current-canvas")}`;
    await expect
      .poll(() => readdir(join(workspace.rootPath, copy)))
      .toEqual(expect.arrayContaining(["canvas.background.html", "canvas.background.svg"]));
    await expect(live).toBeVisible();

    // A page that never yields holds up only itself.
    await writeFile(
      join(workspace.rootPath, copy, "canvas.background.html"),
      page("Stuck", "setTimeout(() => { for (;;); }, 500);"),
    );
    await expect.poll(said).toMatchObject({ words: "Stuck" });
    await button("Canvas style").click();
    await button("Mint").click();
    await expect(canvas).toHaveAttribute("data-paper", "Mint");
    await expect(canvas.locator(".cv-backdrop")).toHaveCount(0);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
