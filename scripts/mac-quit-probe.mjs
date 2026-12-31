import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { expect } from "@playwright/test";
import { start, stop } from "../apps/desktop/e2e/release-sync/computer.ts";

const mac = process.platform === "darwin";
const home = realpathSync(mkdtempSync(join(tmpdir(), "dohc-local-quit-")));
for (const sub of ["AppData/Roaming", "AppData/Local", "Library"])
  mkdirSync(join(home, sub), { recursive: true });
const app = resolve(process.argv[2]);
const pc = { name: "local", home, profile: join(home, "profile"), app, errors: [], log: "" };
let file;
let text = "Trip plan";
for (let step = 0; step < 4; step++) {
  let failure;
  let phase = "launch";
  try {
    const page = await start(pc, true);
    page.setDefaultTimeout(20000);
    const canvas = page.locator("[data-current-canvas]");
    if (step === 0) {
      phase = "create home";
      await page.getByRole("button", { name: "Create folder and canvas" }).click();
      phase = "open Room";
      await canvas
        .locator(".cv-welcome")
        .getByRole("button", { name: "Room", exact: true })
        .click();
      await canvas.getByTestId("chats-lane-composer").waitFor();
      phase = "find home";
      const root = await page.evaluate(
        async () => (await window.dohcDesktop.getWorkspaceRegistry()).workspaces[0].rootPath,
      );
      const rel = relative(home, realpathSync(root));
      assert(rel && !rel.startsWith("..") && !isAbsolute(rel));
      file = join(root, "Journey.md");
      writeFileSync(file, text + "\n", { flag: "wx" });
      phase = "add note";
      await page.locator(".cv-add-button").click();
      await page.locator(".cv-add input").fill("Journey.md");
      await page.getByRole("button", { name: /^Add Journey\.md, file/i }).click();
    }
    phase = "verify the note";
    const editor = canvas.locator('[data-cv-kind="file"] .tiptap[contenteditable="true"]');
    await expect(editor).toContainText(text, { timeout: 30000 });
    if (step < 3) {
      phase = "edit note";
      const marker = "Stage " + (step + 1) + " ";
      await editor.click();
      await page.keyboard.press(mac ? "Meta+ArrowUp" : "Control+Home");
      await page.keyboard.type(marker);
      text = marker + text;
      await expect(editor).toContainText(text);
    }
    phase = "request quit";
  } catch (error) {
    failure = error;
    console.error("[package-quit] first failure", step, phase, String(error).slice(0, 500));
  } finally {
    const t = performance.now();
    console.log("[package-quit] stopping", step, phase);
    let ended;
    try {
      ended = await stop(pc);
    } catch (error) {
      console.error("[package-quit] stop error", String(error).slice(0, 200));
      throw failure ?? error;
    }
    const lines = pc.log.split(/\r?\n/).filter((x) => x.startsWith("[desktop] quit:"));
    console.log(
      "[package-quit]",
      JSON.stringify({ step, ended, lines, elapsed: Math.round(performance.now() - t) }),
    );
    if (failure) throw failure;
    assert.equal(ended, "clean");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /shutdown finished in \d+ ms/);
  }
  assert.equal(readFileSync(file, "utf8").trim(), text);
  assert.deepEqual(pc.errors, []);
  console.log("[package-quit] disk and editor matched", step);
}
console.log("[package-quit] PASS three immediate quits, restarts and all edits preserved");
process.exit(0);
