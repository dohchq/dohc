import { expect, test, type Page } from "@playwright/test";
import { writeFile, readFile, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve, relative } from "node:path";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { launchDesktopApp, desktopRoot } from "./helpers/desktopApp";
import { createCanvas, cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

const first =
  "Build an editable Requests form headed “Ask the garden team” and a private Requests list. Use required Name and Request text fields, without defaults or uniqueness. Keep the list read owner-only. Use createForm and bind the form only to records.create, a link-eligible create operation for those two fields. Verify the frontend and put both on this canvas. Open it here without publishing.";
const second =
  "Find the existing Requests app and list in my Library. Reuse both on this canvas. Change the form heading to the text in headline.txt and verify the result. Keep the same records and access.";
const currentRoom = (page: Page) => page.locator("[data-current-canvas] [data-canvas-room]");
const composer = (page: Page) => currentRoom(page).getByTestId("chats-lane-composer");

async function ask(page: Page, name: string, prompt: string) {
  await createCanvas(page);
  const box = composer(page);
  await expect(box).toBeFocused();
  const agent = currentRoom(page).getByRole("button", { name: "Room agent, Nova", exact: true });
  await expect(agent).toBeVisible();
  if (name !== "Nova") {
    await agent.click();
    await page.getByTestId("room-agents").getByText(name, { exact: true }).click();
  }
  await box.fill(prompt);
  await box.press("Enter");
  await expect(box).toHaveValue("");
}
async function closeDesktop(desktop: Awaited<ReturnType<typeof launchDesktopApp>>) {
  // Also handle builds that warn before closing a live app.
  const confirm = desktop.page
    .getByTestId("recovery-close-anyway")
    .click()
    .catch(() => {});
  await desktop.close();
  await confirm;
}
test("@canvas-room-agent two scripted agents build and revise one working form in separate Rooms", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  const fixture = resolve(desktopRoot, "e2e/fixtures/roomBuilder.mjs");
  const agent = (name: string, mode: string) => ({
    name,
    hue: "olive",
    launch: { command: 'node "' + fixture + '" ' + mode },
    changesFiles: true,
    enabled: true,
    timeoutMinutes: 5,
  });
  const settings = {
    ...DEFAULT_USER_SETTINGS,
    agents: { default: agent("Nova", "build"), river: agent("River", "change") },
  };
  const launch = () => launchDesktopApp({ workspace });
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await writeFile(join(workspace.homeDir, USER_SETTINGS_FILE), JSON.stringify(settings));
    desktop = await launch();
    const { page } = desktop;
    await page.getByRole("button", { name: /Change/ }).click();
    await page.getByLabel("Folder name").fill("Garden");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("button", { name: /Change/ })).toContainText("Garden");
    await page.getByRole("button", { name: "Create folder" }).click();
    await expect(page.getByRole("button", { name: "New canvas", exact: true })).toBeVisible();
    const root = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          dohcDesktop: { getWorkspaceRegistry(): Promise<{ workspaces: { rootPath: string }[] }> };
        }
      ).dohcDesktop;
      const { workspaces } = await api.getWorkspaceRegistry();
      return workspaces[0]!.rootPath;
    });
    expect(basename(root)).toBe("Garden");
    expect(relative(await realpath(workspace.baseDir), await realpath(root))).not.toMatch(
      /^(?:\.\.|[a-z]:)/i,
    );
    const active = (p: Page) => p.locator(".cv-single-title, .cv-tabs [aria-current=page] span");
    await ask(page, "Nova", first);
    const box = composer(page);
    await box.fill("Hold this thought");
    await page.locator(".cv-stage").dispatchEvent("wheel", { deltaX: -1500 });
    await expect(box).not.toBeInViewport();
    const waitForReply = async () => {
      const transcript = currentRoom(page);
      await expect(transcript).toContainText(/Fixture failed|Verified the form/, {
        timeout: 90000,
      });
      await expect(transcript).not.toContainText("Fixture failed", { timeout: 100 });
      await expect(transcript.getByTestId("chats-lane-agent-badge").first()).toBeVisible();
    };
    await waitForReply();
    await expect(active(page)).toHaveText("Garden Requests");
    expect(await active(page).evaluate((tab) => tab.scrollWidth <= tab.clientWidth)).toBe(true);
    await expect(page.getByTestId("app-view-webview")).toBeInViewport();
    await expect
      .poll(() =>
        currentRoom(page)
          .getByTestId("chats-lane-message")
          .evaluateAll((messages) => {
            const rows = messages.map((el) => el.getBoundingClientRect()).sort((a, b) => a.y - b.y);
            return rows.length === 2 && rows[0]!.bottom <= rows[1]!.top + 1;
          }),
      )
      .toBe(true);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("Hold this thought");
    await expect(page.getByTestId("app-publication-dialog")).toHaveCount(0);
    const inForm = async (script: string) => {
      const view = desktop!.page.getByTestId("app-view-webview").filter({ visible: true });
      const id = await view.evaluate((el) =>
        (el as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
      );
      return desktop!.app.evaluate(
        ({ webContents }, { id, script }) =>
          webContents
            .fromId(id)
            ?.mainFrame.framesInSubtree.find((f) => f.url === "about:srcdoc")
            ?.executeJavaScript(script, true),
        { id, script },
      );
    };
    const heading = () => inForm("document.querySelector('h1')?.textContent");
    await expect.poll(heading).toBe("Ask the garden team");
    const guestElement = page.getByTestId("app-view-webview").filter({ visible: true });
    async function point(selector: string) {
      const target = (await inForm(`(() => {
        const el=document.querySelector(${JSON.stringify(selector)});
        if(!el) return null;
        const r=el.getBoundingClientRect();
        return {x:r.left+r.width/2,y:r.top+r.height/2,w:innerWidth,h:innerHeight};
      })()`)) as { x: number; y: number; w: number; h: number } | null;
      if (!target) throw Error("Missing app control " + selector);
      const box = (await guestElement.boundingBox())!;
      expect(target.x).toBeGreaterThan(0);
      expect(target.x).toBeLessThan(target.w);
      expect(target.y).toBeGreaterThan(0);
      expect(target.y).toBeLessThan(target.h);
      return {
        x: box.x + (target.x * box.width) / target.w,
        y: box.y + (target.y * box.height) / target.h,
      };
    }
    async function hoverControl(selector: string) {
      // The guest can lay out its controls before Electron displays the new frame.
      // Wait until the control actually receives the pointer before clicking once.
      await expect
        .poll(async () => {
          const { x, y } = await point(selector);
          await page.mouse.move(x, y);
          return inForm(`document.querySelector(${JSON.stringify(selector)})?.matches(":hover")`);
        })
        .toBe(true);
    }
    async function click(selector: string) {
      await hoverControl(selector);
      await page.mouse.down();
      await page.mouse.up();
    }
    async function send(name: string, request: string) {
      await expect
        .poll(() => inForm("document.querySelector('button[type=submit]')?.disabled"))
        .toBe(false);
      await expect
        .poll(() => inForm("document.querySelector('input')?.getBoundingClientRect().width > 0"))
        .toBe(true);
      await click("input");
      await expect
        .poll(() => inForm("document.activeElement===document.querySelector('input')"))
        .toBe(true);
      await page.keyboard.type(name);
      await page.keyboard.press("Tab");
      await page.keyboard.type(request);
      await expect
        .poll(() => inForm("Array.from(document.querySelectorAll('form input'),el=>el.value)"))
        .toEqual([name, request]);
      await click("button[type=submit]");
      await expect
        .poll(() => inForm("document.querySelector('[role=status]')?.textContent"))
        .toBe("Response received.");
    }
    const list = (p: Page) => p.locator("[data-current-canvas] .cv-live-table");
    await expect
      .poll(() => inForm("innerWidth"))
      .toBeLessThanOrEqual(await guestElement.evaluate((el) => el.clientWidth + 1));
    await send("Mira", "Two pear trees");
    await expect(list(page)).toContainText("Two pear trees");
    await page.locator("#cv-reset").click();
    await expect(page.locator("#cv-reset")).toHaveText("100%");
    // Focusing the grip can pan the stage. Measure the form once the grip is on screen.
    const grip = page.locator('[data-cv-kind="app"] .cv-grip');
    await grip.focus();
    await expect(grip).toBeInViewport();
    await click("button:not([type=submit])");
    await send("Sage", "Mint seeds");
    await expect(list(page)).toContainText("Mint seeds");
    await click("button:not([type=submit])");
    await click("input");
    await page.keyboard.type("Unfinished");
    await page.getByRole("button", { name: "Fit to canvas" }).click();
    await writeFile(join(root, "headline.txt"), "Garden requests");
    await ask(page, "River", second);
    await waitForReply();
    await expect(active(page)).toHaveText("Form Revision");
    // Playwright scales embedded webviews incorrectly when the canvas is zoomed.
    const captureCanvas = async (name: string) => {
      const png = await desktop!.app.evaluate(async ({ BrowserWindow }) =>
        (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage())
          .toPNG()
          .toString("base64"),
      );
      await writeFile(test.info().outputPath(name), Buffer.from(png, "base64"));
    };
    await captureCanvas("room-titles.png");
    await expect(list(page)).toContainText("Two pear trees");
    await expect(page.getByTestId("app-publication-dialog")).toHaveCount(0);
    await expect.poll(heading).toBe("Garden requests");
    await page
      .locator(".cv-tabs")
      .getByRole("button", { name: "Garden Requests", exact: true })
      .click();
    const ready = page.getByTestId("app-view-live-issue").filter({ visible: true });
    await expect(ready).toContainText("Update ready");
    expect(await inForm("document.querySelector('input').value")).toBe("Unfinished");
    await expect
      .poll(() => inForm("innerWidth"))
      .toBeLessThanOrEqual(await guestElement.evaluate((el) => el.clientWidth + 1));
    await hoverControl("input");
    await captureCanvas("draft-update.png");
    await ready.getByRole("button", { name: "Reload app" }).click();
    await expect.poll(heading).toBe("Garden requests");
    await expect(list(page)).toContainText("Two pear trees");
    // Answer the native warning first with Cancel, then with Turn off and reload.
    const warnings = await desktop.app.evaluateHandle(({ dialog }) => {
      const original = dialog.showMessageBox;
      const messages: string[] = [];
      dialog.showMessageBox = async (
        owner: Electron.BaseWindow | Electron.MessageBoxOptions,
        options?: Electron.MessageBoxOptions,
      ) => {
        const box = options ?? owner;
        if (!("message" in box)) throw Error("Missing warning");
        messages.push(box.message);
        if (messages.length === 2) dialog.showMessageBox = original;
        return { response: messages.length - 1, checkboxChecked: false };
      };
      return messages;
    });
    await click("input");
    await page.keyboard.type("Save me");
    const toggle = async () => {
      await page
        .locator('article[data-cv-kind="app"]:visible')
        .getByRole("button", { name: "Widget settings" })
        .click();
      await page.getByRole("menuitemradio", { name: "Live reload", exact: true }).click();
    };
    await toggle();
    await expect
      .poll(() => warnings.jsonValue())
      .toEqual(["Turn off live reload and reopen the approved version?"]);
    expect(await inForm("document.querySelector('input').value")).toBe("Save me");
    await toggle();
    await expect.poll(heading).toBe("Ask the garden team");
    expect(await warnings.jsonValue()).toHaveLength(2);
    await warnings.dispose();
    const files = (await readdir(root)).filter((f) => f.startsWith("canvas-"));
    expect(files).toHaveLength(2);
    const refs = await Promise.all(
      files.map(async (folder) => {
        const raw = await readFile(join(root, folder, "canvas.dohc.json"), "utf8");
        return (JSON.parse(raw).cards as { reference: string }[]).map((c) => c.reference).sort();
      }),
    );
    expect(refs[0]).toHaveLength(3);
    expect(refs[0]).toEqual(refs[1]);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
    await closeDesktop(desktop);
    desktop = null;
    desktop = await launch();
    await expect(active(desktop.page)).toHaveText("Garden Requests");
    await expect(list(desktop.page)).toContainText("Two pear trees");
    await expect.poll(heading).toBe("Garden requests");
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop && { close: () => closeDesktop(desktop!) }, workspace);
  }
});
