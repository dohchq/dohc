import { expect, test, type Locator, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const PRIMARY = process.platform === "darwin" ? "Meta" : "Control";
const go = (page: Page, number: number) => page.keyboard.press(`${PRIMARY}+Digit${number}`);
const FIELD = "<!doctype html><title>Field</title><input autofocus aria-label=Field>";

test("@canvas-number-keys a number opens that canvas from a note, app, web page or visual", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  const server = createServer((_request, response) =>
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(FIELD),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "plan.md",
        contents: "# Plan\n\nBook the hall.\n\n> [!note] Idea\n> Ask the choir.\n",
      },
      {
        path: "sketch.md",
        contents: `# Sketch\n\n\`\`\`html-preview\n${FIELD}\n\`\`\`\n`,
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const canvas = page.locator("[data-current-canvas]");
    const tabs = page.locator("[data-cv-tab]");
    const ids: string[] = [];
    const id = () => canvas.getAttribute("data-current-canvas");
    await page.evaluate(() => {
      const heard: string[] = [];
      Object.assign(window, { heard });
      window.addEventListener("keydown", (event) => {
        if (event.target === document.body && event.key.length === 1) heard.push(event.key);
      });
    });
    // The canvas the number asked for shows, and typing goes to it, not to the
    // note, app or page left behind.
    const opened = async (number: number) => {
      await expect.poll(id).toBe(ids[number - 1]);
      await page.evaluate(() => void (window as unknown as { heard: string[] }).heard.splice(0));
      await page.keyboard.type("lost words");
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { heard: string[] }).heard.join("")))
        .toBe("lost words");
    };
    // The page itself, once it has loaded. The blank page before it never answers once it is replaced.
    const inGuest = (script: string) =>
      app.evaluate(
        ({ webContents }, { url, code }) =>
          webContents
            .getAllWebContents()
            .find((contents) => contents.getType() === "webview" && contents.getURL() === url)
            ?.executeJavaScript(code, true),
        { url: `http://${site}/`, code: script },
      );
    // Playwright's keyboard skips webviews and Electron's own key events, so keys pressed
    // in a web page, app or visual go in through Electron.
    const pressIn = (contents: number, key: string, modifiers: ("control" | "meta")[] = []) =>
      app.evaluate(
        ({ webContents }, { id, key, modifiers }) => {
          const target = webContents.fromId(id)!;
          target.sendInputEvent({ type: "keyDown", keyCode: key, modifiers });
          if (!modifiers.length) target.sendInputEvent({ type: "char", keyCode: key });
          target.sendInputEvent({ type: "keyUp", keyCode: key, modifiers });
        },
        { id: contents, key, modifiers },
      );
    const contentsId = (view: Locator) =>
      view.evaluate((element) =>
        (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
      );
    const PRIMARY_INPUT = process.platform === "darwin" ? ["meta" as const] : ["control" as const];
    const inVisual = (script: string) =>
      app.evaluate(async ({ BrowserWindow }, code) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const frame = window.webContents.mainFrame.framesInSubtree.find((f) =>
          /^http:\/\/127\.0\.0\.1:\d+\/v\//.test(f.url),
        );
        return frame?.executeJavaScript(code, true);
      }, script);
    const VALUE = "document.querySelector('input').value";

    // Canvas 1 holds a note, 2 a web page and 3 a visual in a note.
    await createCanvas(page);
    ids.push((await id())!);
    const plan = await placeCanvasFile(page, "plan.md");
    await createCanvas(page);
    ids.push((await id())!);
    await button("Add").hover();
    await button("Browser").click();
    await page.getByLabel("Web address").fill(site);
    await button("Open").click();
    const web = canvas.getByTestId("browser-view-webview");
    await expect(web).toBeVisible();
    await expect.poll(() => inGuest(VALUE)).toBe("");
    await createCanvas(page);
    ids.push((await id())!);
    const sketch = await placeCanvasFile(page, "sketch.md");
    await expect(tabs).toHaveCount(3);

    // From the canvas, in the order of the tabs. A number past the last does nothing.
    await go(page, 1);
    await opened(1);
    await go(page, 9);
    await go(page, 4);
    await opened(1);

    // While typing in a note. The rest of the sentence stays out of it.
    const editor = plan.getByTestId("markdown-editor");
    await editor.getByText("Book the hall.").click();
    await page.keyboard.type(" Now");
    await expect(editor).toContainText("Now");
    const written = await editor.textContent();
    await go(page, 2);
    await opened(2);
    expect(await page.getByTestId("markdown-editor").first().textContent()).toBe(written);

    // A callout's title keeps its keys from the window, and keeps what was typed.
    await go(page, 1);
    await opened(1);
    const title = plan.locator(".dohc-callout-title-input");
    await title.click();
    await page.keyboard.press("End");
    await page.keyboard.type("s");
    await go(page, 2);
    await opened(2);
    await go(page, 1);
    await opened(1);
    await expect(title).toHaveValue("Ideas");
    await go(page, 2);
    await opened(2);

    // From inside a web page.
    await web.click();
    await inGuest("document.querySelector('input').focus()");
    const webId = await contentsId(web);
    await pressIn(webId, "w");
    await expect.poll(() => inGuest(VALUE)).toBe("w");
    await pressIn(webId, "3", PRIMARY_INPUT);
    await opened(3);
    expect(await inGuest(VALUE)).toBe("w");

    // From inside a visual, once the live editor has taken over from the read-only copy.
    await expect(sketch.getByTestId("markdown-editor")).toHaveAttribute("contenteditable", "true");
    await sketch.getByRole("button", { name: "Run preview", exact: true }).click();
    await expect
      .poll(() => inVisual("document.querySelector('input') !== null").catch(() => false))
      .toBe(true);
    await sketch.getByTestId("visual-frame").click();
    await inVisual("document.querySelector('input').focus()");
    await page.keyboard.type("ink");
    await expect.poll(() => inVisual(VALUE)).toBe("ink");
    const windowId = await app.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.id,
    );
    await pressIn(windowId, "1", PRIMARY_INPUT);
    await opened(1);
    expect(await inVisual(VALUE)).toBe("ink");
    expect(await editor.textContent()).toBe(written);

    // The canvas's own number closes an expanded widget, and another's leaves with it.
    await plan.locator(".cv-grip").dblclick();
    await expect(plan).toHaveAttribute("data-cv-expanded", "");
    await go(page, 1);
    await expect(plan).not.toHaveAttribute("data-cv-expanded");
    expect(await id()).toBe(ids[0]);
    await plan.locator(".cv-grip").dblclick();
    await expect(plan).toHaveAttribute("data-cv-expanded", "");
    await go(page, 2);
    await opened(2);
    await go(page, 1);
    await opened(1);
    await expect(plan).not.toHaveAttribute("data-cv-expanded");

    // An open menu closes with the canvas it belongs to.
    await plan.getByRole("button", { name: "Widget settings", exact: true }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await go(page, 2);
    await opened(2);
    await go(page, 1);
    await opened(1);
    await expect(page.getByRole("menu")).toHaveCount(0);

    // A dialog keeps the canvas it opened over.
    await button("Add").click();
    await expect(page.getByRole("dialog", { name: "Add to canvas" })).toBeVisible();
    await go(page, 2);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Add to canvas" })).toBeHidden();
    expect(await id()).toBe(ids[0]);

    // From inside an app, on a fourth canvas.
    await createCanvas(page);
    ids.push((await id())!);
    const choir = await createCanvasList(page, "Choir");
    // A small dialog keeps its canvas and what was typed, even with focus out of it.
    await widgetMenu(choir, "Search and filter");
    await choir.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter records" });
    await filter.getByLabel("Filter value").fill("Alto");
    await filter.getByRole("heading", { name: "Filter records" }).click();
    await go(page, 1);
    await expect(filter.getByLabel("Filter value")).toHaveValue("Alto");
    expect(await id()).toBe(ids[3]);
    await filter.getByRole("button", { name: "Close filter" }).click();
    await widgetMenu(choir, "Create form");
    await page
      .getByTestId("create-dataset-form-dialog")
      .getByRole("button", { name: "Create form", exact: true })
      .click();
    const form = canvas.locator('article[data-cv-kind="app"]');
    await form.getByRole("button", { name: "Allow and open", exact: true }).click();
    const view = form.getByTestId("app-view-webview");
    const inForm = (script: string) =>
      app.evaluate(({ webContents }, code) => {
        for (const contents of webContents.getAllWebContents()) {
          const frame =
            contents.getType() === "webview" &&
            contents.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          if (frame) return frame.executeJavaScript(code, true);
        }
      }, script);
    await expect
      .poll(() => inForm("document.querySelector('button[type=submit]')?.disabled"))
      .toBe(false);
    await view.focus();
    await inForm("document.querySelector('input').focus()");
    const viewId = await contentsId(view);
    await pressIn(viewId, "1", PRIMARY_INPUT);
    await opened(1);
    expect(await inForm(VALUE)).toBe("");
    await go(page, 4);
    await opened(4);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});
