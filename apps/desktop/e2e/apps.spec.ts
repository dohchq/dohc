import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import { editCell, fieldCells } from "./helpers/dataCollection";
import {
  sharedDatasetViewerOrigin,
  copyAppLink,
  openAppLink,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  closeSettingsIfOpen,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  manageList,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  widgetMenu,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@apps Create form makes no app on cancel, then saves a local form response in its list", async () => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const choir = await createCanvasList(page, "Choir");
    const apps = page.locator('article[data-cv-kind="app"]');
    const form = page.getByTestId("create-dataset-form-dialog");
    await manageList(choir, "Create form");
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toBeHidden();
    await expect(choir).toBeVisible();
    await expect(apps).toHaveCount(0);
    await manageList(choir, "Create form");
    await form.getByRole("button", { name: "Create form", exact: true }).click();
    // The form app opens beside its list and says what it may do before it runs.
    await expect(apps).toHaveCount(1);
    const widget = apps.first();
    await expect(widget.getByTestId("app-access")).toContainText("add records to Choir");
    await expect(page.getByTestId("app-view-webview")).toHaveCount(0);
    await widget.getByRole("button", { name: "Allow and open", exact: true }).click();
    const view = widget.getByTestId("app-view-webview");
    await expect(view).toBeVisible();
    const inForm = (script: string) =>
      app.evaluate(({ webContents }, code) => {
        const guest = webContents
          .getAllWebContents()
          .find((entry) => entry.getType() === "webview");
        const frame = guest?.mainFrame.framesInSubtree.find(
          (child) => child.url === "about:srcdoc",
        );
        return frame?.executeJavaScript(code, true);
      }, script);
    await expect
      .poll(() => inForm("document.querySelector('button[type=submit]')?.disabled"))
      .toBe(false);
    const guestId = () =>
      view.evaluate((element) =>
        (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
      );
    const id = await guestId();
    await expect(choir).toBeVisible();
    await view.focus();
    await inForm("document.querySelector('input').focus()");
    await expect.poll(() => inForm("document.activeElement?.tagName")).toBe("INPUT");
    await inForm(
      "document.activeElement.value = 'River'; document.activeElement.setSelectionRange(2, 2)",
    );
    // Expanding the form and restoring it keeps the same page, with the half-typed answer and caret.
    const grip = (widget: Locator) => widget.locator(".cv-grip");
    await grip(widget).dblclick();
    await expect(widget).toHaveAttribute("data-cv-expanded", "");
    await expect(choir).toBeHidden();
    await expect(view).toBeVisible();
    await expect.poll(() => inForm("document.activeElement?.tagName")).toBe("INPUT");
    await widget.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(widget).not.toHaveAttribute("data-cv-expanded");
    await expect.poll(() => inForm("document.activeElement?.tagName")).toBe("INPUT");
    expect(await inForm("document.activeElement.selectionStart")).toBe(2);
    // Expanding the list hides the form; moving the form with the keyboard keeps its page.
    await grip(choir).dblclick();
    await expect(choir).toHaveAttribute("data-cv-expanded", "");
    await expect(view).toBeHidden();
    await choir.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(view).toBeVisible();
    const before = await widget.evaluate((element) => element.style.transform);
    await grip(widget).focus();
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => widget.evaluate((element) => element.style.transform)).not.toBe(before);
    await expect(view).toBeVisible();
    expect(await guestId()).toBe(id);
    expect(await inForm("document.querySelector('input').value")).toBe("River");
    await inForm("document.querySelector('form').requestSubmit()");
    await expect
      .poll(() => inForm("document.querySelector('[role=status]')?.textContent"))
      .toBe("Response received.");
    // The form covers part of its list, so the person expands the list to edit the new record.
    await grip(choir).dblclick();
    await expect(choir).toHaveAttribute("data-cv-expanded", "");
    const cell = await fieldCells(choir, "Name");
    await expect(cell).toHaveText(["River"]);
    await editCell(choir, cell, "River Park");
    await expect(cell).toHaveText(["River Park"]);
    await choir.getByRole("button", { name: "Undo last edit" }).click();
    await expect(cell).toHaveText(["River"]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@apps undo a doctype repair after restoring another file in History", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const html = "<title>Garden</title>";
  const entry = () => readFile(path.join(temp.rootPath, "garden/index.html"), "utf8");
  try {
    await writeWorkspaceFiles(temp, [
      { path: "garden/index.html", contents: html },
      { path: "plan.txt", contents: "April" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const widget = await placeCanvasApp(page, "garden");
    const fix = widget.getByRole("button", { name: "Add missing line", exact: true });
    const open = widget.getByRole("button", { name: "Open app", exact: true });
    await fix.click();
    await expect(open).toBeVisible();
    expect(await entry()).toBe("<!doctype html>\n" + html);

    // Restoring a different file reloads the canvas while the Undo notice stays.
    const status = await page.evaluate(
      async (input) => {
        const api = (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop;
        const { contentHash } = await api.readWorkspaceText(input);
        if (!contentHash) throw new Error("Could not read plan.txt for the History edit.");
        return (
          await api.writeWorkspaceText({ ...input, expectedContentHash: contentHash, text: "May" })
        ).status;
      },
      { workspaceId, relativePath: "plan.txt" },
    );
    expect(status).toBe("written");
    const originalWidget = await widget.elementHandle();
    const history = await openHomeHistory(page);
    await history
      .locator('[data-testid="engine-moment-open"][data-moment-path="plan.txt"]')
      .first()
      .click();
    await expect(history.getByTestId("engine-diff-lines")).toContainText("May");
    await history.getByTestId("engine-diff-restore-file").click();
    await expect(history.getByTestId("engine-diff-undo-restore")).toBeVisible();
    expect(await readFile(path.join(temp.rootPath, "plan.txt"), "utf8")).toBe("April");
    await expect.poll(() => originalWidget.evaluate((element) => element.isConnected)).toBe(false);
    await history.getByRole("button", { name: "Close", exact: true }).click();
    await closeSettingsIfOpen(page);
    await expect(open).toBeVisible();
    await page.getByTestId("notice-center-toggle").click();
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    await notices
      .locator("[data-notice-row]")
      .filter({ hasText: "Added the first line" })
      .getByRole("button", { name: "Undo" })
      .click();
    if (await notices.isVisible()) await page.keyboard.press("Escape");
    await expect(fix).toBeVisible();
    expect(await entry()).toBe(html);
    await expect(widget.getByTestId("app-view-webview")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps a standalone page in an older home runs only for the session and leaves storage untouched", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const entry = "garden/index.html";
  const write = (label: string) =>
    writeWorkspaceFiles(temp, [
      {
        path: entry,
        contents: `<!doctype html><title>Kitchen garden</title><main>${label}</main>`,
      },
    ]);
  const checkStorage = async () => {
    const files = await readdir(path.join(temp.rootPath, ".dohc"), { recursive: true });
    expect(
      files.filter((file) =>
        /^(collections\.json|(?:local\/)?datasets\/state\.sqlite.*)$/.test(
          file.replaceAll("\\", "/"),
        ),
      ),
    ).toEqual([]);
  };
  try {
    await seedWorkspaceManifest(temp, randomUUID());
    await write("Water the basil");
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await page.getByRole("button", { name: "Open an existing folder", exact: true }).click();
    await createCanvas(page);
    await checkStorage();
    const widget = await placeCanvasApp(page, "garden");
    await expect(widget.getByTestId("app-view-webview")).toBeVisible();
    await expect(widget.getByText("This session only")).toBeVisible();
    await checkStorage();
    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp });
    const restored = desktop.page.locator('article[data-cv-kind="app"]');
    const open = restored.getByRole("button", { name: "Open app", exact: true });
    const guest = restored.getByTestId("app-view-webview");
    await expect(open).toBeVisible();
    await expect(guest).toHaveCount(0);
    await write("Pick the mint");
    await open.click();
    await expect(restored.getByText("The app or home changed. Check it again.")).toBeVisible();
    await expect(guest).toHaveCount(0);
    await restored.getByRole("button", { name: "Try again" }).click();
    await open.click();
    await expect(guest).toBeVisible();
    await checkStorage();
    const { app } = desktop;
    await expect
      .poll(() =>
        app.evaluate(({ webContents }) => {
          const frame = webContents
            .getAllWebContents()
            .find((w) => w.getType() === "webview")
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          return frame?.executeJavaScript("document.querySelector('main')?.textContent");
        }),
      )
      .toBe("Pick the mint");
    await restored.getByRole("button", { name: "Close app" }).click();
    await expect(open).toBeVisible();
    await expect(guest).toHaveCount(0);
    await checkStorage();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps Library Open rechecks a corrected page and choosing list storage ends the session", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const write = (prefix: string) =>
    writeWorkspaceFiles(temp, [
      {
        path: "garden/index.html",
        contents: prefix + "<title>Garden</title><main>Water the basil</main>",
      },
    ]);
  try {
    await seedWorkspaceManifest(temp, randomUUID());
    await write("");
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await page.getByRole("button", { name: "Open an existing folder", exact: true }).click();
    await createCanvas(page);
    const widget = await placeCanvasApp(page, "garden");
    await expect(widget.getByText(/doctype html/i)).toBeVisible();
    await expect(page.getByText(/doctype html/i)).toHaveCount(1);
    await write("<!doctype html>");
    await placeCanvasApp(page, "garden");
    await expect(page.locator('article[data-cv-kind="app"]')).toHaveCount(1);
    const guest = widget.getByTestId("app-view-webview");
    await expect(guest).toBeVisible();
    await expect(widget.getByText("This session only")).toBeVisible();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("button", { name: "Table", exact: true }).click();
    await picker.getByRole("button", { name: "Use this computer", exact: true }).click();
    await expect(picker.getByRole("button", { name: "New table", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(widget.getByRole("button", { name: "Open app", exact: true })).toBeVisible();
    await expect(widget.getByText("Open for this session")).toHaveCount(0);
    await expect(guest).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

async function addGardenFromSearch(page: Page) {
  await createCanvas(page);
  await page.locator('button.cv-icon[aria-label="Search"]').click();
  const find = page.getByRole("dialog", { name: "Search", exact: true });
  await find.getByRole("textbox", { name: "Search this home" }).fill("garden");
  await find.getByRole("button", { name: /^Preview .+, app, garden$/ }).click();
  await find.getByRole("button", { name: "Add to canvas" }).click();
  await expect(page.getByRole("button", { name: "Open app", exact: true })).toBeVisible();
  await expect(page.getByTestId("app-view-webview")).toHaveCount(0);
}

test("@apps adding from Search and restoring a canvas wait for an explicit Library Open", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "garden/index.html",
        contents: "<!doctype html><title>Garden</title><main>Lavender</main>",
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await addGardenFromSearch(page);
    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp });
    const reopened = desktop.page;
    await expect(reopened.getByRole("button", { name: "Open app", exact: true })).toBeVisible();
    const garden = await placeCanvasApp(reopened, "garden");
    await expect(garden.getByTestId("app-view-webview")).toBeVisible();
    await expect(reopened.locator('[data-cv-kind="app"]')).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps App access cancels a Library Open waiting for a reference", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "garden/index.html",
        contents: "<!doctype html><title>Garden</title><main>Lavender</main>",
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page, app } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await addGardenFromSearch(page);
    for (const via of ["menu", "widget"]) {
      const gate = await app.evaluateHandle(({ ipcMain }) => {
        const handlers = (
          ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> }
        )._invokeHandlers;
        const channel = "desktop:make-work-reference";
        const original = handlers.get(channel)!;
        const publication = "desktop:publish-owner-app";
        const publish = handlers.get(publication)!;
        let release: (() => void) | undefined;
        let checked = false;
        handlers.set(channel, async (...args) => {
          const result = await original(...args);
          handlers.set(channel, original);
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return result;
        });
        return {
          waiting: () => !!release,
          resume() {
            handlers.set(publication, (...args) => {
              if ((args[1] as { action: string }).action === "checkLocal") checked = true;
              return publish(...args);
            });
            release!();
          },
          finish() {
            handlers.set(publication, publish);
            return checked;
          },
        };
      });
      const widget = await placeCanvasApp(page, "garden");
      await expect.poll(() => gate.evaluate((g) => g.waiting())).toBe(true);
      if (via === "menu") await widgetMenu(widget, "App access");
      else await widget.getByTestId("app-view-review").click();
      const dialog = page.getByTestId("app-publication-dialog");
      await expect(dialog.getByTestId("app-publication-approve")).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toBeHidden();
      const prompt = widget.getByRole("button", { name: "Open app", exact: true });
      await expect(prompt).toBeVisible();
      await gate.evaluate((g) => g.resume());
      // A second round trip lets the renderer handle the first reply and request
      // checkLocal if it still thinks the earlier Open is current.
      await page.evaluate(
        (workspaceId) =>
          (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.makeWorkReference({
            workspaceId,
            target: { kind: "app", path: "garden" },
          }),
        workspaceId,
      );
      expect(await gate.evaluate((g) => g.finish()), via).toBe(false);
      await gate.dispose();
      await expect(prompt).toBeVisible();
      await expect(page.getByTestId("app-view-webview")).toHaveCount(0);
    }
    await placeCanvasApp(page, "garden");
    await expect(page.getByTestId("app-view-webview")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps opens a static workspace app in the sandboxed preview", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const sentinel = "Static app preview crossed the Electron boundary.";

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "demo/index.html",
        contents: `<!doctype html><title>Launch app</title><main>${sentinel}</main>`,
      },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page, app: electronApp } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);

    // Stop just before the real approval so a later edit is available to live reload on launch.
    type Waiting = { resumeApproval?: () => void };
    await electronApp.evaluate(({ ipcMain }) => {
      const handlers = (
        ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> }
      )._invokeHandlers;
      const channel = "desktop:publish-owner-app";
      const handler = handlers.get(channel)!;
      handlers.set(channel, async (...args: unknown[]) => {
        if ((args[1] as { action: string }).action === "approve") {
          handlers.set(channel, handler);
          await new Promise<void>((resolve) => {
            (globalThis as Waiting).resumeApproval = resolve;
          });
        }
        return handler(...args);
      });
    });
    const widget = await placeCanvasApp(page, "demo");
    await expect
      .poll(() => electronApp.evaluate(() => !!(globalThis as Waiting).resumeApproval))
      .toBe(true);
    const entry = "demo/index.html";
    const contents = "<!doctype html><title>Launch app</title><main>Replacement</main>";
    await writeWorkspaceFiles(temp, [{ path: entry, contents }]);
    await expect
      .poll(async () => {
        const moments = await readHistoryMoments(page, workspaceId, entry);
        const latest = moments?.sort((a, b) => b.momentOrder - a.momentOrder)[0];
        if (!latest) return null;
        const detail = await page.evaluate(
          (input) =>
            (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.readEngineMoment(
              input,
            ),
          { workspaceId, momentId: latest.id },
        );
        return detail.moment?.afterText;
      })
      .toBe(contents);
    await electronApp.evaluate(() => (globalThis as Waiting).resumeApproval!());
    const view = widget.getByTestId("app-view-webview");
    await expect(view).toBeVisible();
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    await expect
      .poll(() =>
        electronApp.evaluate(async ({ webContents }, id) => {
          const frame = webContents
            .fromId(id)
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          return frame
            ? frame.executeJavaScript("document.querySelector('main')?.textContent ?? null", true)
            : null;
        }, guestId),
      )
      .toBe(sentinel);
    await expect(widget.getByRole("button", { name: "Update app", exact: true })).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps tells its owner in the browser that an app stopped working, with its error", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const context = await browser.newContext();
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "broken/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      { path: "broken/main.ts", contents: 'throw new Error("trips is undefined");\n' },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const widget = await placeCanvasApp(page, "broken");
    await widget.getByTestId("app-view-review").click();
    const publication = page.getByTestId("app-publication-dialog");
    await publication.getByTestId("app-publication-approve").click();
    await expect(publication).toBeHidden();

    // Open in browser hands the address to the system browser. The test takes it there instead.
    await electronApp.evaluate(({ shell }) => {
      const state = globalThis as typeof globalThis & { opened?: string };
      shell.openExternal = async (url) => {
        state.opened = url;
      };
    });
    await widgetMenu(widget, "App access");
    await publication.getByRole("button", { name: "Open in browser", exact: true }).click();
    const opened = () =>
      electronApp.evaluate(() => (globalThis as typeof globalThis & { opened?: string }).opened);
    await expect.poll(opened).toBeTruthy();

    const tab = await context.newPage();
    await tab.goto((await opened())!);
    await expect(tab.getByRole("status")).toHaveText(
      "This app stopped working. Open it again in dohc.",
    );
    await expect(tab.getByText("Error: trips is undefined", { exact: true })).toBeVisible();
    await expect(tab.locator("iframe")).toHaveCount(0);
  } finally {
    await context.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@apps keeps preview frames from loading workspace files", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "secret.png",
        contents: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwAAi/gMJABvyA/1NQqYrAAAAAElFTkSuQmCC",
          "base64",
        ),
      },
      { path: "secret.js", contents: 'self.secret = "workspace secret";' },
      {
        path: "notes/preview.html",
        contents: "<!doctype html><title>Preview</title><main>Preview ready</main>",
      },
      {
        path: "probe/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      { path: "probe/main.ts", contents: 'document.body.innerHTML = "<h1>Probe</h1>";\n' },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page, app: electronApp } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    const secretUrl = `dohc-file://${workspace.workspaceId}/secret.png`;
    const scriptUrl = `dohc-file://${workspace.workspaceId}/secret.js`;

    const loadImage = (url: string) =>
      new Promise<string>((resolve) => {
        const img = new Image();
        img.onload = () => resolve("loaded");
        img.onerror = () => resolve("blocked");
        img.src = url;
      });
    // A sandboxed frame inside the desktop window shares its session and policy, so only the
    // check on who asks keeps workspace files from it. It runs before the window's own load,
    // which would otherwise leave it a cached copy of the image.
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.dataset.testid = "inner-probe";
      frame.srcdoc = "<!doctype html><title>Inner</title>";
      document.body.append(frame);
    });
    const inner = await (await page.getByTestId("inner-probe").elementHandle())!.contentFrame();
    await expect.poll(() => inner!.evaluate(() => document.title)).toBe("Inner");
    expect(await inner!.evaluate(loadImage, secretUrl)).toBe("blocked");
    await page.getByTestId("inner-probe").evaluate((frame) => frame.remove());
    expect(await page.evaluate(loadImage, secretUrl)).toBe("loaded");

    // The same probe runs in an HTML file's preview and in an approved app: neither its own
    // page, a sandboxed frame inside it, nor a worker it starts can load a workspace file.
    type Probe = { url: string; script: string; frames: boolean };
    const probe = async ({ url, script, frames }: Probe) => {
      const own = await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve("loaded");
        img.onerror = () => resolve("blocked");
        img.src = url;
      });
      const read = await fetch(url).then(
        (response) => response.text().then(() => "read"),
        () => "blocked",
      );
      // An app's policy runs only the scripts it lists, so a frame it makes has no script to probe with.
      const nested = !frames
        ? "not probed"
        : await new Promise((resolve) => {
            const frame = document.createElement("iframe");
            frame.setAttribute("sandbox", "allow-scripts");
            addEventListener("message", (event) => {
              if (event.source === frame.contentWindow) resolve(event.data);
            });
            frame.srcdoc = `<!doctype html><script>
          const url = ${JSON.stringify(url)};
          const image = new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve("loaded");
            img.onerror = () => resolve("blocked");
            img.src = url;
          });
          const read = fetch(url).then((response) => response.text()).then(() => "read", () => "blocked");
          Promise.all([image, read]).then(([image, read]) => parent.postMessage({ image, read }, "*"));
        </script>`;
            document.body.append(frame);
          });
      const worker = await new Promise((resolve) => {
        const source = `try { importScripts(${JSON.stringify(script)}); postMessage(self.secret ?? "none"); } catch { postMessage("blocked"); }`;
        const running = new Worker(
          URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
        );
        running.onmessage = (event) => resolve(event.data);
        // A page whose policy forbids workers gets an error event instead of a running worker.
        running.onerror = () => resolve("not started");
      });
      return { own, read, nested, worker };
    };

    await createCanvas(page);
    const file = await placeCanvasFile(page, "notes/preview.html");
    const preview = file.getByTestId("visual-frame");
    await expect(file.frameLocator('[data-testid="visual-frame"]').locator("main")).toHaveText(
      "Preview ready",
      { timeout: 20_000 },
    );
    const frame = await (await preview.elementHandle())!.contentFrame();
    // Neither an HTML file's preview nor an app may start workers at all.
    expect(
      await frame!.evaluate(probe, { url: secretUrl, script: scriptUrl, frames: true }),
    ).toEqual({
      own: "blocked",
      read: "blocked",
      nested: { image: "blocked", read: "blocked" },
      worker: "not started",
    });

    const widget = await placeCanvasApp(page, "probe");
    await widget.getByRole("button", { name: "Open app", exact: true }).click();
    const view = widget.getByTestId("app-view-webview");
    await expect(view).toBeVisible();
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    const inApp = (code: string) =>
      electronApp.evaluate(
        async ({ webContents }, { id, code }) => {
          const frame = webContents
            .fromId(id)
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          return frame ? frame.executeJavaScript(code, true) : null;
        },
        { id: guestId, code },
      );
    await expect
      .poll(() => inApp("document.querySelector('h1')?.textContent ?? null"))
      .toBe("Probe");
    expect(
      await inApp(
        `(${probe.toString()})(${JSON.stringify({ url: secretUrl, script: scriptUrl, frames: false })})`,
      ),
    ).toEqual({ own: "blocked", read: "blocked", nested: "not probed", worker: "not started" });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps places an app from the Library and opens it from the keyboard", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "demo/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      {
        path: "demo/main.ts",
        contents: 'document.body.innerHTML = "<h1>From the Library</h1>";\n',
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page, app: electronApp } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);

    await page.getByRole("button", { name: "Add", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    const search = picker.getByRole("textbox", { name: "Search library", exact: true });
    await expect(search).toBeFocused();
    await page.keyboard.type("demo");
    const entry = picker.getByRole("button", { name: /^Add .+, app, demo$/ });
    await expect(entry).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(entry).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toBeHidden();
    const widget = page.locator('article[data-cv-kind="app"]');
    await expect(widget).toHaveCount(1);
    const open = widget.getByRole("button", { name: "Open app", exact: true });
    await open.focus();
    await page.keyboard.press("Enter");
    const view = widget.getByTestId("app-view-webview");
    await expect(view).toBeVisible();
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    await expect
      .poll(() =>
        electronApp.evaluate(async ({ webContents }, id) => {
          const frame = webContents
            .fromId(id)
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          return frame
            ? frame.executeJavaScript("document.querySelector('h1')?.textContent ?? null", true)
            : null;
        }, guestId),
      )
      .toBe("From the Library");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// A click in a preview never reaches the page, so a widget's menu closes
// when the preview takes focus.
test("@apps closes a widget's menu when a click lands in its preview", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "notes/preview.html",
        contents:
          "<!doctype html><title>Preview</title><main><button>Inside the preview</button></main>",
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const file = await placeCanvasFile(page, "notes/preview.html");
    const inside = file
      .frameLocator('[data-testid="visual-frame"]')
      .getByRole("button", { name: "Inside the preview" });
    await expect(inside).toBeVisible({ timeout: 20_000 });

    // The top bar stops being a drag region while the menu is open, so a
    // press on it reaches the page too. The menu can paint before the effect
    // that marks it open runs, so the region is polled.
    const topBarRegion = () =>
      page
        .locator(".cv-top")
        .filter({ visible: true })
        .evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region"));
    expect(await topBarRegion()).toBe("drag");
    await file.getByRole("button", { name: "Widget settings", exact: true }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect.poll(topBarRegion).toBe("no-drag");
    await inside.click();
    await expect(menu).toBeHidden();
    await expect.poll(topBarRegion).toBe("drag");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@apps finds an app declared only by app.publish.json and publishes it again after its folder moves", async ({}, info) => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace(),
    workspaceId = randomUUID(),
    userId = "moved-app-owner";
  const exchangeKey = randomBytes(32).toString("base64url");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let relay: SyncRelayHandle | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "poll/app.publish.json",
        contents: JSON.stringify({
          entryPath: "main.ts",
          inputs: ["main.ts", "style.css"],
          packageMap: {},
        }),
      },
      {
        path: "poll/main.ts",
        contents: 'import "./style.css";\ndocument.body.innerHTML = "<h1>Trip poll</h1>";\n',
      },
      { path: "poll/style.css", contents: "h1 { color: rgb(4, 5, 6); }\n" },
    ]);
    relay = await spawnSyncRelay({
      dbPath: path.join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer test:${userId}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: userId },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId,
      token: `test:${userId}`,
    });
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);

    const publishAndOpen = async (root: string) => {
      await createCanvas(page);
      const widget = await placeCanvasApp(page, root);
      await widget.getByTestId("app-view-review").click();
      const publication = page.getByTestId("app-publication-dialog");
      const approve = publication.getByTestId("app-publication-approve");
      await expect(approve).toHaveText("Approve and open");
      await expect(approve).toBeEnabled();
      await expect(publication.getByTestId("app-access")).toContainText("No workspace data");
      await approve.click();
      await expect(publication).toBeHidden();
      const view = widget.getByTestId("app-view-webview");
      await expect(view).toBeVisible();
      const guestId = await view.evaluate((element) =>
        (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
      );
      await expect
        .poll(() =>
          electronApp.evaluate(async ({ webContents }, id) => {
            const frame = webContents
              .fromId(id)
              ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
            return frame
              ? frame.executeJavaScript("document.querySelector('h1')?.textContent ?? null", true)
              : null;
          }, guestId),
        )
        .toBe("Trip poll");
      await widgetMenu(widget, "Publish app");
      const linkRow = publication.getByTestId("app-publish-link");
      await linkRow.getByRole("button", { name: "Create link", exact: true }).click();
      await expect(
        publication.getByRole("heading", { name: "Publish for anyone with the link", exact: true }),
      ).toBeVisible();
      await expect(publication.getByTestId("app-publication-source-paths")).toContainText(
        `${root}/main.ts`,
      );
      await publication.getByRole("button", { name: "Publish", exact: true }).click();
      await expect(
        publication
          .getByRole("status")
          .filter({ hasText: "App published. Anyone with the link can open it." }),
      ).toBeVisible();
      const appUrl = await copyAppLink(info, electronApp, linkRow);
      await publication.getByRole("button", { name: "Close", exact: true }).click();
      const guest = await shared!.browser.newPage();
      guest.on("pageerror", (error) => shared!.failures.push(error.message));
      await openAppLink(guest, appUrl);
      const heading = guest
        .frameLocator("iframe")
        .getByRole("heading", { name: "Trip poll", exact: true });
      await expect(heading).toHaveCSS("color", "rgb(4, 5, 6)");
      await guest.screenshot({ path: info.outputPath(`${root.replaceAll("/", "-")}-guest.png`) });
      await guest.close();
    };

    await publishAndOpen("poll");
    await mkdir(path.join(workspace.rootPath, "trip"));
    await rename(
      path.join(workspace.rootPath, "poll"),
      path.join(workspace.rootPath, "trip", "poll"),
    );
    // The Library offers the app at its new folder and no longer at the old one.
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("textbox", { name: "Search library", exact: true }).fill("poll");
    await expect(picker.getByRole("button", { name: /, app, trip\/poll$/ })).toHaveCount(1);
    await expect(picker.getByRole("button", { name: /, app, poll$/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await publishAndOpen("trip/poll");
    expect(shared.failures).toEqual([]);
  } finally {
    try {
      await shared?.close();
    } finally {
      try {
        await relay?.stop();
      } finally {
        await cleanupDesktopWorkspace(desktop, workspace);
      }
    }
  }
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

test("@apps keeps an approved app off this computer and local networks, and lets it reach the internet", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  // A service on this computer the app must never reach, as the macOS QA pass found it could.
  const hits: string[] = [];
  const local = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "access-control-allow-origin": "*" });
    response.end("local secret");
  });
  local.on("upgrade", (request, socket) => {
    hits.push(`UPGRADE ${request.url}`);
    socket.destroy();
  });
  // Any connection at all, such as WebRTC's TURN over TCP, which sends no HTTP request.
  let connections = 0;
  local.on("connection", () => connections++);
  // WebRTC's STUN goes over UDP, which no proxy sees.
  const stun = createSocket("udp4");
  const stunPackets: string[] = [];
  stun.on("message", (_message, from) => stunPackets.push(`${from.address}:${from.port}`));
  // A stand-in for a site on the internet: the guard checks its public address, and the test build routes it here.
  const internet = createServer((request, response) => {
    const to = new URL(request.url ?? "/", "http://public.test").searchParams.get("to");
    if (to) {
      response.writeHead(302, { location: to, "access-control-allow-origin": "*" });
      response.end();
      return;
    }
    response.writeHead(200, { "access-control-allow-origin": "*" });
    response.end(`public ${request.method}`);
  });
  try {
    const localPort = await listen(local);
    const internetPort = await listen(internet);
    const stunPort = await new Promise<number>((resolve) =>
      stun.bind(0, "127.0.0.1", () => resolve(stun.address().port)),
    );
    await writeWorkspaceFiles(workspace, [
      {
        path: "probe/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      { path: "probe/main.ts", contents: 'document.body.innerHTML = "<h1>Probe</h1>";\n' },
    ]);
    desktop = await launchDesktopApp({
      workspace,
      env: {
        DOHC_TEST_APP_NETWORK: JSON.stringify({
          hosts: {
            "public.test": ["93.184.215.14"],
            "loopback.test": ["127.0.0.1"],
            "rebind.test": ["93.184.215.14", "127.0.0.1"],
            "lan.test": ["192.168.1.20"],
          },
          routes: { "93.184.215.14:80": internetPort },
        }),
      },
    });
    const { page, app: electronApp } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const widget = await placeCanvasApp(page, "probe");
    await widget.getByTestId("app-view-review").click();
    const publication = page.getByTestId("app-publication-dialog");
    const approve = publication.getByTestId("app-publication-approve");
    await expect(approve).toHaveText("Approve and open");
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect(publication).toBeHidden();
    const view = widget.getByTestId("app-view-webview");
    await expect(view).toBeVisible();
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    const inApp = (script: string) =>
      electronApp.evaluate(
        async ({ webContents }, { id, script }) => {
          const frame = webContents
            .fromId(id)
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
          return frame ? frame.executeJavaScript(script, true) : null;
        },
        { id: guestId, script },
      );
    // The app loads through its own launch server, which the guard lets through.
    await expect
      .poll(() => inApp("document.querySelector('h1')?.textContent ?? null"))
      .toBe("Probe");

    const here = `127.0.0.1:${localPort}`;
    const probe = `(async () => {
      const read = (url, init) => fetch(url, init).then((r) => r.text(), () => "refused");
      const xhr = (url) => new Promise((done) => { const x = new XMLHttpRequest(); x.open("GET", url); x.onload = () => done(x.responseText); x.onerror = () => done("refused"); x.send(); });
      const socket = (url) => new Promise((done) => { const w = new WebSocket(url); w.onopen = () => { w.close(); done("open"); }; w.onerror = () => done("refused"); });
      const events = (url) => new Promise((done) => { const e = new EventSource(url); e.onopen = () => { e.close(); done("open"); }; e.onerror = () => { e.close(); done("refused"); }; });
      const local = ${JSON.stringify(`http://${here}`)};
      const webRtc = async () => {
        const peer = new RTCPeerConnection({ iceServers: [
          { urls: ${JSON.stringify(`stun:127.0.0.1:${stunPort}`)} },
          { urls: ${JSON.stringify(`turn:127.0.0.1:${localPort}?transport=tcp`)}, username: "u", credential: "p" },
        ] });
        peer.createDataChannel("probe");
        const gathered = new Promise((done) => {
          peer.onicegatheringstatechange = () => peer.iceGatheringState === "complete" && done();
          setTimeout(done, 5000);
        });
        await peer.setLocalDescription(await peer.createOffer());
        await gathered;
        peer.close();
        return "offered";
      };
      return {
        get: await read(local + "/get"),
        post: await read(local + "/post", { method: "POST", body: "x" }),
        otherLoopback: await read(${JSON.stringify(`http://127.0.0.2:${localPort}/other`)}),
        localhost: await read(${JSON.stringify(`http://localhost:${localPort}/localhost`)}),
        subLocalhost: await read(${JSON.stringify(`http://app.localhost:${localPort}/sub`)}),
        ipv6: await read(${JSON.stringify(`http://[::1]:${localPort}/ipv6`)}),
        mapped: await read(${JSON.stringify(`http://[::ffff:127.0.0.1]:${localPort}/mapped`)}),
        decimal: await read("http://2130706433:${localPort}/decimal"),
        zero: await read("http://0.0.0.0:${localPort}/zero"),
        lan: await read("http://192.168.1.20/"),
        privateTen: await read("http://10.0.0.1/"),
        linkLocal: await read("http://169.254.169.254/latest/meta-data/"),
        cgnat: await read("http://100.64.0.1/"),
        mdns: await read("http://printer.local/"),
        nameToLoopback: await read(${JSON.stringify(`http://loopback.test:${localPort}/name`)}),
        nameToLan: await read("http://lan.test/"),
        rebinding: await read(${JSON.stringify(`http://rebind.test:${localPort}/rebind`)}),
        redirectToLoopback: await read("http://public.test/?to=" + encodeURIComponent(local + "/redirected")),
        redirectToName: await read("http://public.test/?to=" + encodeURIComponent(${JSON.stringify(`http://loopback.test:${localPort}/redirected-name`)})),
        xhr: await xhr(local + "/xhr"),
        webSocket: await socket(${JSON.stringify(`ws://${here}/socket`)}),
        eventSource: await events(local + "/events"),
        webRtc: await webRtc(),
        publicGet: await read("http://public.test/"),
        publicPost: await read("http://public.test/", { method: "POST", body: "x" }),
      };
    })()`;
    const results = (await inApp(probe)) as Record<string, string>;
    const { publicGet, publicPost, webRtc, ...refused } = results;
    expect(refused).toEqual(
      Object.fromEntries(Object.keys(refused).map((key) => [key, "refused"])),
    );
    expect({ publicGet, publicPost }).toEqual({
      publicGet: "public GET",
      publicPost: "public POST",
    });
    expect(webRtc).toBe("offered");
    expect({ hits, connections, stunPackets }).toEqual({
      hits: [],
      connections: 0,
      stunPackets: [],
    });
  } finally {
    stun.close();
    local.close();
    internet.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

// A 1x1 PNG, so the published page proves it embeds a local image.
const coverPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("@apps publishes a static app that a guest opens by link", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace(),
    workspaceId = randomUUID(),
    userId = "static-app-owner";
  const exchangeKey = randomBytes(32).toString("base64url");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let relay: SyncRelayHandle | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "reading-list/index.html",
        contents: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Reading list</title>
    <link rel="stylesheet" href="./styles.css" id="sheet">
    <style>h1 { letter-spacing: 2px; }</style>
    <style media="print">main { color: rgb(255, 0, 0); }</style>
    <script type="application/json" id="config">{"heading":"Reading list"}</script>
    <script>window.steps = ["head:" + JSON.parse(document.getElementById("config").textContent).heading + ":" + !!document.querySelector("main") + ":" + !!document.getElementById("sheet")];
      queueMicrotask(() => steps.push("microtask"));</script>
  </head>
  <body class="shelf" style="background-image: url(img/cover-2x.png)">
    <main>
      <h1>Reading list</h1>
      <div id="box"><script>steps.push("box:" + document.currentScript.parentElement.id + ":" + !!document.getElementById("books"));</script></div>
      <ul id="books"></ul>
      <img alt="Cover" src="cover.png">
      <img alt="Sharp cover" srcset="cover.png 1x, img/cover-2x.png 2x">
      <img alt="" name="createElement" src="cover.png">
      <p role="status"></p>
      <p id="order"></p>
    </main>
    <script src="books.js"></script>
    <script>throw new Error("A broken script stops only itself.");</script>
    <script>
      for (const title of books) {
        const item = Document.prototype.createElement.call(document, "li");
        item.textContent = title;
        document.getElementById("books").append(item);
      }
      steps.push("classic");
    </script>
    <script type="module">steps.push("A"); throw new Error("A broken module stops only itself.");</script>
    <script defer src="later.js"></script>
    <script type="module" src="./count.js"></script>
  </body>
</html>
`,
      },
      {
        path: "reading-list/styles.css",
        contents:
          ".shelf main { color: rgb(1, 2, 3); background: url(img/cover-2x.png) repeat; }\n",
      },
      {
        path: "reading-list/later.js",
        contents: 'steps.push("B:" + document.currentScript.hasAttribute("defer"));\n',
      },
      { path: "reading-list/img/cover-2x.png", contents: coverPng },
      {
        path: "reading-list/books.js",
        contents: 'const books = ["The Design of Everyday Things", "Thinking in Systems"];\n',
      },
      {
        path: "reading-list/count.js",
        contents:
          'document.querySelector("[role=status]").textContent = `${document.querySelectorAll("li").length} books`;\nsteps.push("C");\ndocument.getElementById("order").textContent = steps.join(" ");\n',
      },
      { path: "reading-list/cover.png", contents: coverPng },
    ]);
    relay = await spawnSyncRelay({
      dbPath: path.join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer test:${userId}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: userId },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId,
      token: `test:${userId}`,
    });
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);

    await createCanvas(page);
    const widget = await placeCanvasApp(page, "reading-list");
    await widgetMenu(widget, "Publish app");
    const publication = page.getByTestId("app-publication-dialog");
    const linkRow = publication.getByTestId("app-publish-link");
    await linkRow.getByRole("button", { name: "Create link", exact: true }).click();
    await expect(
      publication.getByRole("heading", { name: "Publish for anyone with the link", exact: true }),
    ).toBeVisible();
    const sources = publication.getByTestId("app-publication-source-paths");
    for (const file of [
      "index.html",
      "styles.css",
      "books.js",
      "later.js",
      "count.js",
      "cover.png",
      "img/cover-2x.png",
    ])
      await expect(sources).toContainText(`reading-list/${file}`);
    await page.screenshot({ path: info.outputPath("static-app-review.png") });
    await publication.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(
      publication
        .getByRole("status")
        .filter({ hasText: "App published. Anyone with the link can open it." }),
    ).toBeVisible();
    const appUrl = await copyAppLink(info, desktop.app, linkRow);
    await publication.getByRole("button", { name: "Close", exact: true }).click();

    const guest = await shared.browser.newPage();
    guest.on("pageerror", (error) => shared!.failures.push(error.message));
    await openAppLink(guest, appUrl);
    const app = guest.frameLocator("iframe");
    await expect(app.getByRole("heading", { name: "Reading list", exact: true })).toBeVisible();
    await expect(app.getByRole("listitem")).toHaveText([
      "The Design of Everyday Things",
      "Thinking in Systems",
    ]);
    await expect(app.getByRole("status")).toHaveText("2 books");
    await expect(app.locator("main")).toHaveCSS("color", "rgb(1, 2, 3)");
    await expect(app.getByRole("heading", { name: "Reading list", exact: true })).toHaveCSS(
      "letter-spacing",
      "2px",
    );
    await expect
      .poll(() =>
        app
          .getByRole("img", { name: "Cover", exact: true })
          .evaluate((image) => (image as HTMLImageElement).naturalWidth),
      )
      .toBe(1);
    await expect(app.getByRole("img", { name: "Sharp cover" })).toHaveAttribute(
      "srcset",
      /^data:image\/png;base64,\S+ 1x, data:image\/png;base64,\S+ 2x$/,
    );
    await expect(app.locator("body")).toHaveCSS(
      "background-image",
      /^url\("data:image\/png;base64,/,
    );
    await expect(app.locator("main")).toHaveCSS(
      "background-image",
      /^url\("data:image\/png;base64,/,
    );
    await expect(app.locator("#config")).toHaveCount(1);
    await expect(app.locator("#order")).toHaveText(
      "head:Reading list:false:true microtask box:box:false classic A B:true C",
    );
    await expect(app.locator("#sheet")).toHaveJSProperty("tagName", "STYLE");
    await guest.screenshot({ path: info.outputPath("static-app-guest.png") });
    expect(
      shared.failures.filter(
        (message) => !/A broken (?:script|module) stops only itself\./.test(message),
      ),
    ).toEqual([]);
  } finally {
    try {
      await shared?.close();
    } finally {
      try {
        await relay?.stop();
      } finally {
        await cleanupDesktopWorkspace(desktop, workspace);
      }
    }
  }
});
