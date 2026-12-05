import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { activityPin, editorTabTestId } from "../src/testPins";
import { siteTabPath } from "../src/renderer/workbench/workbenchState";
import { collectionCommand } from "./helpers/dataCollection";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  showExplorerFiles,
  writeWorkspaceFiles,
} from "./helpers/workspace";
import type { AppViewEvent } from "../src/ipc/bridgeContract";

type MainProbe = typeof globalThis & {
  __appViewProbe?: {
    urls: string[];
    openExternal: typeof import("electron").shell.openExternal;
    attaches: Array<{ src: string; refused: boolean; partition: string }>;
    guestsCreated: number;
  };
};
type FrameProbe = typeof globalThis & {
  __appViewFrames?: Array<{ url: string; error: string | null }>;
};
type RendererProbe = Window & {
  __appViewEvents?: AppViewEvent[];
  __stopAppViewEvents?: () => void;
};
const appRoot = "registrations-form";
const frontend = `
const main = document.createElement('main');
main.innerHTML = '<h1>App isolation fixture</h1><a id="blank" target="_blank" href="https://example.com/blank">New window</a> <a id="plain" href="https://example.com/plain">Plain link</a> <a id="javascript" href="javascript:void(0)">Script link</a> <a id="file" href="file:///dohc-app-view-sentinel.txt">File link</a> <a id="mailto" href="mailto:app-view@example.com">Mail link</a> <button id="popup">Window open</button> <a id="download" download="app-view-sentinel.txt" href="data:text/plain,blocked">Download</a> <button id="permission">Permission</button> <output id="permission-result"></output> <button id="counter">Count</button> <output id="count">0</output> <input id="focus" aria-label="App input">';
document.body.append(main);
document.getElementById('popup').addEventListener('click', () => window.open('https://example.com/popup'));
document.getElementById('permission').addEventListener('click', async () => { document.getElementById('permission-result').textContent = await Notification.requestPermission(); });
document.getElementById('counter').addEventListener('click', () => { const out = document.getElementById('count'); out.textContent = String(Number(out.textContent) + 1); });
addEventListener('message', (event) => { if (event.data?.kind === 'dohc-app-channel' && event.ports[0]) window.hostPort = event.ports[0]; });
`;
const sendNotice = (id: string, notice: { message: string; detail?: string }) =>
  `new Promise((resolve) => { window.hostPort.onmessage = (event) => resolve(event.data); window.hostPort.postMessage(${JSON.stringify({ id, op: "host.notice", ...notice })}); })`;

async function guestIds(app: ElectronApplication) {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter(
        (contents) =>
          contents.getType() === "webview" &&
          /^http:\/\/127\.0\.0\.1:\d+\/bootstrap(?:#|$)/.test(contents.getURL()),
      )
      .map((contents) => contents.id),
  );
}
async function inFrame(
  app: ElectronApplication,
  id: number,
  script: string,
  child = true,
): Promise<unknown> {
  return app.evaluate(
    async ({ webContents }, input) => {
      const contents = webContents.fromId(input.id);
      if (!contents) throw Error("App guest disappeared.");
      const frame = input.child
        ? contents.mainFrame.framesInSubtree.find((frame) => frame.url === "about:srcdoc")
        : contents.mainFrame;
      if (!frame) throw Error("App frame has not loaded.");
      return frame.executeJavaScript(input.script, true);
    },
    { id, script, child },
  );
}
async function clickApp(app: ElectronApplication, id: number, selector: string) {
  await inFrame(app, id, `document.querySelector(${JSON.stringify(selector)}).click(); true`);
}
async function ready(page: Page) {
  const view = page.locator('[data-testid="app-view-webview"]:visible');
  await shown(view);
  await expect(view).not.toHaveClass(/opacity-0/);
  await expect(page.getByTestId("app-view-loading")).toHaveCount(0);
}
// A real click, routed from dohc's window into the app. Only a press lets a link leave dohc.
async function pressApp(page: Page, app: ElectronApplication, id: number, selector: string) {
  const view = (await page.getByTestId("app-view-webview").boundingBox())!;
  const [frameX, frameY] = (await inFrame(
    app,
    id,
    "(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()",
    false,
  )) as [number, number];
  const [x, y] = (await inFrame(
    app,
    id,
    `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
  )) as [number, number];
  await page.mouse.click(view.x + frameX + x, view.y + frameY + y);
}
async function injectGuest(page: Page, src: string, preload: string) {
  await page.evaluate(
    ({ src, preload }) => {
      const view = document.createElement("webview");
      view.setAttribute("partition", "persist:injected");
      view.setAttribute("preload", preload);
      view.setAttribute("src", src);
      view.dataset.injected = "true";
      document.body.append(view);
    },
    { src, preload },
  );
}
async function dragTabTo(page: Page, tab: Locator, group: Locator) {
  const from = (await tab.boundingBox())!;
  const to = (await group.boundingBox())!;
  await page.mouse.move(from.x + Math.min(16, from.width / 2), from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 80, { steps: 8 });
  await page.mouse.up();
}
// Whether the app shows a light or dark page in its tab's bottom-left corner, clear of the fixture's content and of
// toasts. A guest can't capture itself, and a clipped capture of the window leaves the guest out.
async function appBackground(page: Page, app: ElectronApplication) {
  const view = (await page.getByTestId("app-view-webview").boundingBox())!;
  const point = {
    x: view.x + 4,
    y: view.y + view.height - 8,
    width: page.viewportSize()?.width ?? (await page.evaluate(() => innerWidth)),
  };
  const png = await page.screenshot();
  const [r, g, b] = await app.evaluate(
    ({ nativeImage }, { data, point }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
      const scale = image.getSize().width / point.width;
      const pixel = image
        .crop({
          x: Math.round(point.x * scale),
          y: Math.round(point.y * scale),
          width: 1,
          height: 1,
        })
        .toBitmap();
      return [pixel[2]!, pixel[1]!, pixel[0]!];
    },
    { data: png.toString("base64"), point },
  );
  return Math.min(r, g, b) >= 200
    ? "light"
    : Math.max(r, g, b) <= 40
      ? "dark"
      : `rgb(${r}, ${g}, ${b})`;
}
async function shown(locator: Locator) {
  await expect.poll(() => locator.isVisible()).toBe(true);
}
async function hidden(locator: Locator) {
  await expect.poll(() => locator.isVisible()).toBe(false);
}

async function overlayAboveApp(page: Page, overlay: Locator) {
  await expect
    .poll(() =>
      overlay.evaluate((element) => {
        const app = document.querySelector('[data-testid="app-view-webview"]');
        if (!app) return false;
        const a = app.getBoundingClientRect(),
          b = element.getBoundingClientRect();
        const left = Math.max(a.left, b.left),
          right = Math.min(a.right, b.right);
        const top = Math.max(a.top, b.top),
          bottom = Math.min(a.bottom, b.bottom);
        if (left >= right || top >= bottom) return false;
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return hit === element || (!!hit && element.contains(hit));
      }),
    )
    .toBe(true);
}

async function createFormApp(
  electronApp: ElectronApplication,
  page: Page,
  workspace: Parameters<typeof writeWorkspaceFiles>[0],
  beforeForm?: () => Promise<void>,
) {
  await electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
  );
  const collectionDialog = page.getByTestId("new-collection-dialog");
  await shown(collectionDialog);
  await collectionDialog.getByLabel("Collection name").fill("Registrations");
  await collectionDialog.getByRole("button", { name: "Rules for Name" }).click();
  await collectionDialog.getByLabel("Require Name").check();
  await collectionDialog.getByTestId("new-collection-create").click();
  await hidden(collectionDialog);
  const collection = page.getByRole("region", { name: "Registrations", exact: true });
  await shown(collection);
  await beforeForm?.();
  await (await collectionCommand(collection, "Create form")).click();
  const formDialog = page.getByTestId("create-dataset-form-dialog");
  await shown(formDialog);
  await formDialog.getByRole("button", { name: "Create form", exact: true }).click();
  await hidden(formDialog);
  await writeWorkspaceFiles(workspace, [{ path: `${appRoot}/frontend.js`, contents: frontend }]);
}

test("@app-view approved app guests preserve isolation, links, permissions, overlays, and workbench keys", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await page.evaluate(async (workspaceId) => {
      await window.dohcDesktop!.setWorkspaceSettings({
        workspaceId,
        patch: { privacy: { confirmExternalLinks: false } },
      });
      const probe = window as RendererProbe;
      probe.__appViewEvents = [];
      probe.__stopAppViewEvents = window.dohcDesktop!.onAppViewEvent((event) =>
        probe.__appViewEvents!.push(event),
      );
    }, workspaceId);
    const downloads = join(workspace.baseDir, "blocked-downloads");
    await mkdir(downloads);
    await electronApp.evaluate(({ app, shell, BrowserWindow }, downloads) => {
      const probe = globalThis as MainProbe;
      probe.__appViewProbe = {
        urls: [],
        openExternal: shell.openExternal,
        attaches: [],
        guestsCreated: 0,
      };
      shell.openExternal = async (url) => {
        probe.__appViewProbe!.urls.push(url);
      };
      app.setPath("downloads", downloads);
      // Added after dohc's own handlers, so these record what dohc decided.
      BrowserWindow.getAllWindows()[0]!.webContents.on(
        "will-attach-webview",
        (event, _preferences, params) => {
          probe.__appViewProbe!.attaches.push({
            src: params.src,
            refused: event.defaultPrevented,
            partition: params.partition,
          });
        },
      );
      app.on("web-contents-created", (_event, contents) => {
        if (contents.getType() === "webview") probe.__appViewProbe!.guestsCreated++;
      });
    }, downloads);
    const attaches = () =>
      electronApp.evaluate(() => (globalThis as MainProbe).__appViewProbe!.attaches);
    const guestsCreated = () =>
      electronApp.evaluate(() => (globalThis as MainProbe).__appViewProbe!.guestsCreated);
    const preload = pathToFileURL(join(workspace.baseDir, "injected-preload.js")).href;
    const removeInjected = () =>
      page.evaluate(() =>
        document.querySelectorAll("[data-injected]").forEach((view) => view.remove()),
      );

    await createFormApp(electronApp, page, workspace);
    await openExplorerHome(page);
    const row = page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`);
    await shown(row);
    await row.click();
    await shown(page.getByTestId("app-view-unapproved"));
    expect(await guestIds(electronApp)).toEqual([]);
    expect(
      await electronApp.evaluate(
        ({ webContents }) =>
          webContents
            .getAllWebContents()
            .filter((contents) => /^http:\/\/127\.0\.0\.1:\d+\/bootstrap/.test(contents.getURL()))
            .length,
      ),
    ).toBe(0);
    // An unapproved app has no address dohc issued, so a guest the page adds itself is refused before Electron creates it.
    const unissued = `http://127.0.0.1:1/bootstrap#${"a".repeat(43)}`;
    await injectGuest(page, unissued, preload);
    await expect
      .poll(attaches)
      .toContainEqual({ src: unissued, refused: true, partition: "persist:injected" });
    await removeInjected();
    expect(await guestsCreated()).toBe(0);

    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await shown(review);
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    const appTab = page.getByTestId(editorTabTestId(siteTabPath(appRoot)));
    await appTab.getByRole("button", { name: /^Close / }).click();
    await row.click();
    await ready(page);
    await expect.poll(async () => (await guestIds(electronApp)).length).toBe(1);
    const guestId = (await guestIds(electronApp))[0]!;
    // A throw ends a poll at once, and the app's frame can attach after the guest does.
    await expect
      .poll(() =>
        inFrame(electronApp, guestId, "document.querySelector('h1')?.textContent").catch(
          () => null,
        ),
      )
      .toBe("App isolation fixture");
    expect(
      await inFrame(
        electronApp,
        guestId,
        "[document.querySelector('iframe').getBoundingClientRect().top, document.documentElement.scrollHeight <= innerHeight]",
        false,
      ),
    ).toEqual([0, true]);
    // The approved app's address admits one guest, in the app's own partition. A second guest at the same address is
    // refused. Only the injected element asks for its own partition, so that refusal isn't dohc's webview attaching
    // again. The page drops the address's fragment once it loads, so the address comes from main's record.
    const admitted = (await attaches()).filter((attach) => !attach.refused);
    const { src: issued, partition } = admitted.at(-1)!;
    expect(partition).toMatch(/^dohc-app:[a-f0-9]+$/);
    await expect
      .poll(() =>
        electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)!.getURL(), guestId),
      )
      .toBe(issued.split("#")[0]);
    await injectGuest(page, issued, preload);
    await expect
      .poll(attaches)
      .toContainEqual({ src: issued, refused: true, partition: "persist:injected" });
    await removeInjected();
    // Electron created a guest only for each attach dohc admitted.
    expect(await guestsCreated()).toBe(admitted.length);
    expect(await guestIds(electronApp)).toEqual([guestId]);
    // Electron doesn't report a guest's preload or partition, so the session shows the partition and the globals below
    // show there's no preload.
    const isolation = await electronApp.evaluate(
      ({ webContents, BrowserWindow, session }, { id, partition }) => {
        const guest = webContents.fromId(id)!;
        const owner = BrowserWindow.getAllWindows().find(
          (window) => window.webContents === guest.hostWebContents,
        )!.webContents;
        const prefs = (
          guest as typeof guest & { getLastWebPreferences(): import("electron").WebPreferences }
        ).getLastWebPreferences();
        return {
          sandbox: prefs.sandbox,
          contextIsolation: prefs.contextIsolation,
          nodeIntegration: prefs.nodeIntegration,
          nodeIntegrationInSubFrames: prefs.nodeIntegrationInSubFrames,
          webviewTag: prefs.webviewTag,
          issuedSession: guest.session === session.fromPartition(partition),
          distinctSession: guest.session !== owner.session,
        };
      },
      { id: guestId, partition },
    );
    expect(isolation).toEqual({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      issuedSession: true,
      distinctSession: true,
    });
    for (const child of [false, true])
      expect(
        await inFrame(
          electronApp,
          guestId,
          "['dohcDesktop','require','process','ipcRenderer','electron'].map(key => typeof window[key])",
          child,
        ),
      ).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);

    const recorded = () =>
      electronApp.evaluate(() => (globalThis as MainProbe).__appViewProbe!.urls);
    const expected: string[] = [];
    for (const [selector, url] of [
      ["#blank", "https://example.com/blank"],
      ["#plain", "https://example.com/plain"],
      ["#popup", "https://example.com/popup"],
      ["#mailto", "mailto:app-view@example.com"],
    ]) {
      await pressApp(page, electronApp, guestId, selector!);
      expected.push(url!);
      await expect.poll(recorded).toEqual(expected);
      await expect
        .poll(() =>
          electronApp.evaluate(({ webContents }, id) => webContents.fromId(id)!.getURL(), guestId),
        )
        .toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/);
      expect(await inFrame(electronApp, guestId, "document.querySelector('h1')?.textContent")).toBe(
        "App isolation fixture",
      );
    }
    // Without a press, the app can't send anyone out of dohc. #mailto used up the last one.
    await clickApp(electronApp, guestId, "#plain");
    await inFrame(electronApp, guestId, "window.open('https://example.com/unprompted'); true");
    expect(await recorded()).toEqual(expected);
    // An iframe the app adds at an outside address loads nothing and opens nothing. Main records each child frame
    // that commits: an outside page that loaded would show up without an error.
    await electronApp.evaluate(({ webContents }, id) => {
      const guest = webContents.fromId(id)!;
      const frames: Array<{ url: string; error: string | null }> = [];
      guest.on("did-frame-navigate", (_event, url, _code, _status, isMainFrame) => {
        if (!isMainFrame) frames.push({ url, error: null });
      });
      guest.on("did-fail-load", (_event, _code, error, url, isMainFrame) => {
        if (!isMainFrame) frames.push({ url, error });
      });
      (globalThis as FrameProbe).__appViewFrames = frames;
    }, guestId);
    expect(
      String(
        await inFrame(
          electronApp,
          guestId,
          `new Promise(resolve => {
      addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective + ' ' + event.blockedURI), { once: true });
      const frame = document.createElement('iframe'); frame.src = 'https://example.com/framed'; document.body.append(frame);
    })`,
        ),
      ),
    ).toMatch(/^frame-src https:\/\/example\.com/);
    await expect
      .poll(() =>
        electronApp.evaluate(() =>
          (globalThis as FrameProbe).__appViewFrames!.filter((frame) =>
            frame.url.startsWith("https://example.com"),
          ),
        ),
      )
      .toEqual([{ url: "https://example.com/framed", error: "ERR_BLOCKED_BY_CSP" }]);
    expect(await recorded()).toEqual(expected);
    for (const selector of ["#javascript", "#file"]) {
      await pressApp(page, electronApp, guestId, selector);
      // A main-process round trip follows the click before checking that nothing opened.
      expect(await recorded()).toEqual(expected);
    }
    expect(
      await page.evaluate(() =>
        (window as RendererProbe)
          .__appViewEvents!.filter((event) => event.kind === "external-link")
          .map((event) => event.url),
      ),
    ).toEqual(expected);
    await clickApp(electronApp, guestId, "#permission");
    await expect
      .poll(() =>
        inFrame(electronApp, guestId, "document.getElementById('permission-result').textContent"),
      )
      .toBe("denied");
    await clickApp(electronApp, guestId, "#download");
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as RendererProbe).__appViewEvents!.some(
            (event) =>
              event.kind === "download-blocked" && event.filename === "app-view-sentinel.txt",
          ),
        ),
      )
      .toBe(true);
    // On Windows, Chromium creates a temporary file before the cancel and deletes it after. The last check below
    // still requires the folder to stay empty.
    await expect.poll(() => readdir(downloads)).toEqual([]);

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        async ({ theme, workspaceId }) => {
          document.documentElement.dataset.theme = theme;
          await window.dohcDesktop!.appView({
            action: "colorScheme",
            workspaceId,
            colorScheme: theme,
          });
        },
        { theme, workspaceId },
      );
      await expect
        .poll(() =>
          inFrame(electronApp, guestId, "matchMedia('(prefers-color-scheme: dark)').matches"),
        )
        .toBe(theme === "dark");
      expect(
        await inFrame(electronApp, guestId, "getComputedStyle(document.querySelector('h1')).color"),
      ).toBe("rgb(0, 0, 0)");
      await expect.poll(() => appBackground(page, electronApp)).toBe("light");
      await inFrame(
        electronApp,
        guestId,
        "document.documentElement.style.colorScheme = 'light dark'; true",
      );
      await expect.poll(() => appBackground(page, electronApp)).toBe(theme);
      await inFrame(electronApp, guestId, "document.documentElement.style.colorScheme = ''; true");
      await expect.poll(() => appBackground(page, electronApp)).toBe("light");
      await page.getByTestId("tabs-overflow").last().click();
      const menu = page.getByTestId("tabs-overflow-menu");
      await shown(menu);
      await overlayAboveApp(page, menu);
      await page.screenshot({ path: testInfo.outputPath(`app-menu-${theme}.png`) });
      await menu.locator('[role="menuitem"][aria-current="true"]').click();
      await hidden(menu);
      await ready(page);
      await clickApp(electronApp, guestId, "#counter");
      await expect
        .poll(() => inFrame(electronApp, guestId, "document.getElementById('count').textContent"))
        .toBe(theme === "light" ? "1" : "3");
      await page.getByTestId("app-view-review").click();
      await shown(review);
      await overlayAboveApp(page, review);
      await page.screenshot({ path: testInfo.outputPath(`app-review-${theme}.png`) });
      await review.getByRole("button", { name: "Close", exact: true }).click();
      await hidden(review);
      await ready(page);
      await clickApp(electronApp, guestId, "#counter");
      await expect
        .poll(() => inFrame(electronApp, guestId, "document.getElementById('count').textContent"))
        .toBe(theme === "light" ? "2" : "4");
    }
    await inFrame(electronApp, guestId, "document.getElementById('focus').focus(); true");
    await electronApp.evaluate(({ webContents }, id) => {
      const guest = webContents.fromId(id)!;
      guest.focus();
      guest.sendInputEvent({
        type: "keyDown",
        keyCode: "P",
        modifiers: [process.platform === "darwin" ? "meta" : "control"],
      });
      guest.sendInputEvent({
        type: "keyUp",
        keyCode: "P",
        modifiers: [process.platform === "darwin" ? "meta" : "control"],
      });
    }, guestId);
    await shown(page.getByTestId("quick-open"));
    await page.getByTestId("quick-open").getByRole("combobox").press("Escape");
    await hidden(page.getByTestId("quick-open"));
    // Reload reloads the same guest, so the app starts over in a new frame, which main gives dohc's dark scheme. Until
    // then, a read through main can reach the old frame and wait for its renderer to exit. Playwright's frame fails at once.
    const guestUrl = await electronApp.evaluate(
      ({ webContents }, id) => webContents.fromId(id)!.getURL(),
      guestId,
    );
    const guest = electronApp.windows().find((window) => window.url() === guestUrl)!;
    const appFrame = async (script: string) => guest.mainFrame().childFrames()[0]!.evaluate(script);
    await page.getByTestId("app-view-reload").click();
    await expect
      .poll(() => appFrame("document.getElementById('count')?.textContent").catch(() => null))
      .toBe("0");
    await ready(page);
    expect(await guestIds(electronApp)).toEqual([guestId]);
    // Playwright's own session on the new frame sets light, the scheme it emulates, before any read through it runs.
    // Users have no such session, so this sends dohc's scheme again. Only main's session on the new frame can carry it.
    await expect
      .poll(async () => {
        await page.evaluate(
          (workspaceId) =>
            window.dohcDesktop!.appView({
              action: "colorScheme",
              workspaceId,
              colorScheme: "dark",
            }),
          workspaceId,
        );
        return appFrame("matchMedia('(prefers-color-scheme: dark)').matches");
      })
      .toBe(true);
    await clickApp(electronApp, guestId, "#counter");
    await expect
      .poll(() => inFrame(electronApp, guestId, "document.getElementById('count').textContent"))
      .toBe("1");
    expect(
      await inFrame(electronApp, guestId, "matchMedia('(prefers-color-scheme: dark)').matches"),
    ).toBe(true);
    expect(await readdir(downloads)).toEqual([]);
  } finally {
    if (desktop) {
      await desktop.page
        .evaluate(() => (window as RendererProbe).__stopAppViewEvents?.())
        .catch(() => {});
      await desktop.app
        .evaluate(({ shell }) => {
          const probe = (globalThis as MainProbe).__appViewProbe;
          if (probe) shell.openExternal = probe.openExternal;
          delete (globalThis as MainProbe).__appViewProbe;
        })
        .catch(() => {});
    }
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view an app's notice stays in Notices after its tab closes, and Try again opens the app", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWorkspaceFromFirstRun(page, workspace);
    await createFormApp(electronApp, page, workspace);
    await openExplorerHome(page);
    await page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`).click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    const guestId = (await guestIds(electronApp))[0]!;
    await expect
      .poll(() => inFrame(electronApp, guestId, "!!window.hostPort").catch(() => false))
      .toBe(true);

    expect(
      await inFrame(
        electronApp,
        guestId,
        sendNotice("first", {
          message: "Bank import stopped at row 40",
          detail: "Row 40 has no date. Fix it in the statement and import again.",
        }),
      ),
    ).toEqual({ id: "first", ok: true, value: { recorded: true } });
    expect(
      await inFrame(electronApp, guestId, sendNotice("soon", { message: "Another failure" })),
    ).toEqual({ id: "soon", ok: true, value: { recorded: false } });
    await expect(
      page.locator('[data-testid^="workspace-shell-"]').filter({ hasText: "reported a problem" }),
    ).toHaveCount(0);

    const appTab = page.getByTestId(editorTabTestId(siteTabPath(appRoot)));
    await appTab.hover();
    await appTab.getByRole("button", { name: /^Close / }).click();
    await expect(appTab).toHaveCount(0);

    await page.getByTestId("notice-center-toggle").click();
    const row = page
      .getByTestId("notice-center")
      .locator("[data-notice-row]")
      .filter({ hasText: "Registrations reported a problem" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Bank import stopped at row 40");
    await expect(row).not.toContainText("Another failure");
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await page.screenshot({
        animations: "disabled",
        path: testInfo.outputPath(`app-notice-${theme}.png`),
      });
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

    await row.getByRole("button", { name: "Try again", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(appTab).toHaveCount(1);
    await ready(page);
    expect(consoleErrors).toEqual([]);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view a pinned app keeps its page while hidden, and opens a newer approval when it shows again", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "notes-app/index.html",
        contents: "<!doctype html><title>Notes app</title><main>Static notes</main>",
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWorkspaceFromFirstRun(page, workspace);
    await createFormApp(electronApp, page, workspace);
    await openExplorerHome(page);
    const formRow = page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`);
    const notesRow = page.locator('[data-testid="sites-row"][data-root="notes-app"]');
    await formRow.click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    const appTab = page.getByTestId(editorTabTestId(siteTabPath(appRoot)));
    await appTab.hover();
    await appTab.getByRole("button", { name: /^Close / }).click();
    await expect(page.getByTestId("app-view-webview")).toHaveCount(0);

    for (const row of [formRow, notesRow]) {
      await row.hover();
      await page.getByRole("button", { name: "Pin to sidebar" }).click();
    }
    const pinned = page.getByTestId("activity-pinned-app");
    await expect(pinned).toHaveCount(2);
    const explorer = page.getByTestId(activityPin("explorer"));
    const view = page.getByTestId("app-view-webview");
    await pinned.nth(0).click();
    await ready(page);
    const [guestId] = await guestIds(electronApp);
    await expect
      .poll(() =>
        inFrame(electronApp, guestId!, "!!document.getElementById('counter')").catch(() => false),
      )
      .toBe(true);
    await clickApp(electronApp, guestId!, "#counter");
    await clickApp(electronApp, guestId!, "#counter");
    const kept = async () => {
      await ready(page);
      expect(await guestIds(electronApp)).toEqual([guestId]);
      expect(
        await inFrame(electronApp, guestId!, "document.getElementById('count').textContent"),
      ).toBe("2");
    };

    await explorer.click();
    await hidden(view);
    await pinned.nth(0).click();
    await kept();
    await pinned.nth(1).click();
    await expect(
      page.frameLocator('[data-testid="site-preview-frame"]').locator("main"),
    ).toHaveText("Static notes");
    await hidden(view);
    await pinned.nth(0).click();
    await kept();
    await page.keyboard.press("ControlOrMeta+b");
    await hidden(view);
    await page.keyboard.press("ControlOrMeta+b");
    await kept();

    await explorer.click();
    await writeWorkspaceFiles(workspace, [
      { path: `${appRoot}/frontend.js`, contents: `${frontend}\nwindow.revision = 2;\n` },
    ]);
    await formRow.click();
    await ready(page);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const trigger = page.locator('[data-testid="app-view-review"]:visible');
    await expect(trigger).toHaveAttribute("data-status", "changed");
    await trigger.click();
    await expect(review.getByTestId("app-publication-approve")).toHaveText("Approve changes");
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    await appTab.hover();
    await appTab.getByRole("button", { name: /^Close / }).click();
    await expect(view).toHaveCount(0);
    await pinned.nth(0).click();
    await ready(page);
    await expect(review).toHaveCount(0);
    const [revisedId] = await guestIds(electronApp);
    expect(revisedId).not.toBe(guestId);
    await expect
      .poll(() => inFrame(electronApp, revisedId!, "window.revision ?? null").catch(() => null))
      .toBe(2);

    await explorer.click();
    await formRow.hover();
    await page
      .locator("li")
      .filter({ has: formRow })
      .getByRole("button", { name: "Unpin" })
      .click();
    await expect(pinned).toHaveCount(1);
    await expect.poll(() => guestIds(electronApp)).toEqual([]);
    await expect(view).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view a Collection app's one review control says whether its approval is current", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWorkspaceFromFirstRun(page, workspace);
    await createFormApp(electronApp, page, workspace);
    await openExplorerHome(page);
    await page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`).click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await shown(review);
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    const trigger = page.getByTestId("app-view-review");
    await expect(trigger).toHaveAttribute("data-status", "approved");
    await expect(trigger).toHaveAccessibleName("Approved");
    await expect(page.getByTestId("site-preview-share")).toHaveCount(0);
    await page.screenshot({
      animations: "disabled",
      path: testInfo.outputPath("app-approved.png"),
    });
    await writeWorkspaceFiles(workspace, [
      { path: `${appRoot}/frontend.js`, contents: `${frontend}\n// edited\n` },
    ]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(trigger).toHaveAttribute("data-status", "changed");
    await expect(trigger).toHaveAccessibleName("Changes ready");
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath("app-changed.png") });
    await trigger.click();
    await shown(review);
    await expect(review.getByTestId("app-publication-approve")).toHaveText("Approve changes");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view an app keeps its page when its tab moves to another editor group, and takes focus from its tab", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "notes.md", contents: "# Notes\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWorkspaceFromFirstRun(page, workspace);
    await createFormApp(electronApp, page, workspace);
    await openExplorerHome(page);
    const row = page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`);
    await shown(row);
    await row.click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await shown(review);
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    await expect.poll(async () => (await guestIds(electronApp)).length).toBe(1);
    const guestId = (await guestIds(electronApp))[0]!;
    await expect
      .poll(() =>
        inFrame(electronApp, guestId, "document.querySelector('h1')?.textContent").catch(
          () => null,
        ),
      )
      .toBe("App isolation fixture");

    const typed = "lisbon";
    await pressApp(page, electronApp, guestId, "#focus");
    await expect
      .poll(() => inFrame(electronApp, guestId, "document.activeElement?.id"))
      .toBe("focus");
    // Keys go through the window, as a keyboard's do. The app runs in a child frame with its own process, and the
    // guest's sendInputEvent reaches only the guest's top frame.
    await page.keyboard.type(typed);
    await expect
      .poll(() => inFrame(electronApp, guestId, "document.getElementById('focus').value"))
      .toBe(typed);
    await clickApp(electronApp, guestId, "#counter");
    await clickApp(electronApp, guestId, "#counter");
    await expect
      .poll(() => inFrame(electronApp, guestId, "document.getElementById('count').textContent"))
      .toBe("2");
    const load = await inFrame(electronApp, guestId, "window.pageLoad = String(Math.random())");

    // A note beside the app gives the layout a second group. An app tab can't be split into one.
    await showExplorerFiles(page);
    await explorerRow(page, "notes.md").click();
    await expect(page.getByTestId("view-markdown")).toBeVisible();
    await page.getByTestId("create-editor-group-right").click();
    const leftGroup = page.getByRole("region", { name: "Editor group 1" });
    const rightGroup = page.getByRole("region", { name: "Editor group 2" });
    await expect(rightGroup.getByTestId(editorTabTestId("notes.md"))).toBeVisible();
    const appTab = editorTabTestId(siteTabPath(appRoot));
    // A press near the tab's start, which the tab-row actions never cover.
    await leftGroup.getByTestId(appTab).click({ position: { x: 16, y: 16 } });
    await ready(page);

    const appControls =
      "[...document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled])')]";
    const divider = page.getByRole("separator", { name: "Resize editor groups" });
    await pressApp(page, electronApp, guestId, "#focus");
    await inFrame(electronApp, guestId, `${appControls}[0].focus(); true`);
    await page.keyboard.press("Shift+Tab");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const focused = document.activeElement;
          return (
            !!focused?.closest("[data-app-group-id]") &&
            focused.localName !== "webview" &&
            !focused.matches("[data-app-stop]")
          );
        }),
      )
      .toBe(true);
    await divider.focus();
    await page.keyboard.press("Shift+Tab");
    await expect
      .poll(() => inFrame(electronApp, guestId, `document.activeElement === ${appControls}.at(-1)`))
      .toBe(true);
    await page.keyboard.press("Tab");
    await expect(divider).toBeFocused();

    const webview = page.getByTestId("app-view-webview");
    const noteGroupActive = async () => {
      await rightGroup
        .getByTestId(editorTabTestId("notes.md"))
        .click({ position: { x: 16, y: 16 } });
      await expect(rightGroup).toHaveAttribute("data-active");
    };
    const sidebarEnd = page.getByTestId("sidebar-resize");
    const allTabs = leftGroup.getByRole("button", {
      name: "All tabs in editor group 1",
      exact: true,
    });
    await noteGroupActive();
    await sidebarEnd.focus();
    for (const control of [
      leftGroup.getByTestId(appTab),
      leftGroup.getByTestId("editor-tabs-new-page"),
      allTabs,
      page.getByTestId("app-view-reload"),
      page.getByTestId("app-view-open-browser"),
      page.getByTestId("app-view-review"),
      page.getByTestId("site-preview-show-source"),
      page.getByTestId("app-view-inspector-toggle"),
    ]) {
      await page.keyboard.press("Tab");
      await expect(control).toBeFocused();
    }
    await expect(leftGroup).toHaveAttribute("data-active");
    await noteGroupActive();
    await sidebarEnd.focus();
    await page.keyboard.press("Tab");
    await expect(leftGroup.getByTestId(appTab)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(webview).toBeFocused();
    await noteGroupActive();
    await leftGroup.getByTestId(appTab).click({ position: { x: 16, y: 16 } });
    await expect(webview).toBeFocused();
    await noteGroupActive();
    await allTabs.click();
    const allTabsMenu = page.getByTestId("tabs-overflow-menu");
    await expect(allTabsMenu).toBeVisible();
    await expect
      .poll(() => allTabsMenu.evaluate((menu) => menu.contains(document.activeElement)))
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(allTabsMenu).toBeHidden();

    await dragTabTo(page, leftGroup.getByTestId(appTab), rightGroup);

    await expect(rightGroup.getByTestId(appTab)).toBeVisible();
    await expect(leftGroup.getByTestId(appTab)).toHaveCount(0);
    await ready(page);
    await expect
      .poll(async () => {
        const [view, group] = [
          await page.getByTestId("app-view-webview").boundingBox(),
          await rightGroup.boundingBox(),
        ];
        return (
          !!view &&
          !!group &&
          view.x >= group.x - 1 &&
          view.x + view.width <= group.x + group.width + 1
        );
      })
      .toBe(true);
    await expect(webview).toBeFocused();
    expect(await guestIds(electronApp)).toEqual([guestId]);
    expect(await inFrame(electronApp, guestId, "window.pageLoad")).toBe(load);
    expect(await inFrame(electronApp, guestId, "document.getElementById('focus').value")).toBe(
      typed,
    );
    expect(
      await inFrame(electronApp, guestId, "document.getElementById('count').textContent"),
    ).toBe("2");

    await leftGroup.getByTestId(editorTabTestId("notes.md")).click({ position: { x: 16, y: 16 } });
    await expect(leftGroup).toHaveAttribute("data-active");
    await allTabs.click();
    await allTabsMenu.getByRole("menuitem", { name: "Close group", exact: true }).click();
    await expect(page.getByRole("region", { name: /^Editor group \d+$/ })).toHaveCount(1);
    await expect(webview).toBeFocused();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view owner data inspector toggles, shows live trace, runs SQL and EXPLAIN, refuses writes, and renders in light and dark themes", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);

    const cliDataset = (request: Record<string, unknown>) =>
      sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "dataset",
          args: {
            cwd: workspace.rootPath,
            actor: "agent",
            request: { workspaceId, ...request } as never,
          },
        },
        { stateDir: workspace.homeDir },
      ) as Promise<Record<string, unknown>>;
    const ownerDataset = async (request: Record<string, unknown>) =>
      JSON.parse(
        await page.evaluate(
          async (input) => JSON.stringify(await window.dohcDesktop!.dataset(JSON.parse(input))),
          JSON.stringify({ workspaceId, ...request }),
        ),
      ) as {
        kind: string;
        preparationId: string;
        approvalDigest: string;
        revision: {
          revisionSha256: string;
          definition: { operations: Array<{ name: string; kind: string }> };
        };
      };

    // The Collection's rules throw for one name, so the trace keeps what a failed operation threw.
    const thrownName = "Throws on purpose";
    let createOperation = "";
    await createFormApp(electronApp, page, workspace, async () => {
      const { datasets } = (await cliDataset({ action: "list", limit: 20 })) as {
        datasets: Array<{ datasetPath: string; name: string }>;
      };
      const descriptorPath = datasets.find((d) => d.name === "Registrations")!.datasetPath;
      const { dataset: generated } = (await cliDataset({
        action: "describe",
        datasetPath: descriptorPath,
      })) as { dataset: { revisionSha256: string } };
      const { operationsPath } = JSON.parse(
        await readFile(join(workspace.rootPath, descriptorPath), "utf8"),
      ) as { operationsPath: string };
      const source = await readFile(join(workspace.rootPath, operationsPath), "utf8");
      await writeWorkspaceFiles(workspace, [
        {
          path: operationsPath,
          contents: `${source}for (const [name, run] of Object.entries(globalThis.operations)) globalThis.operations[name] = (ctx, input) => { if (Object.values(input?.values ?? {}).includes(${JSON.stringify(thrownName)})) throw new TypeError("demo failure"); return run(ctx, input); };\n`,
        },
      ]);
      // Preparing reads the engine's copy, which takes the edit once the file watcher sees it.
      let prepared!: Awaited<ReturnType<typeof ownerDataset>>;
      await expect
        .poll(async () => {
          prepared = await ownerDataset({
            action: "prepareMigration",
            datasetPath: descriptorPath,
            migrationPath: null,
          });
          if (prepared.revision.revisionSha256 !== generated.revisionSha256) return true;
          await ownerDataset({ action: "discardMigration", preparationId: prepared.preparationId });
          return false;
        })
        .toBe(true);
      const approved = await ownerDataset({
        action: "approveMigration",
        preparationId: prepared.preparationId,
        revisionSha256: prepared.revision.revisionSha256,
        approvalDigest: prepared.approvalDigest,
      });
      expect(approved.kind).toBe("migrated");
      createOperation = approved.revision.definition.operations.find(
        (o) => o.kind === "create",
      )!.name;
    });

    const listed = (await cliDataset({ action: "list", limit: 20 })) as {
      kind: string;
      datasets: Array<{ datasetPath: string; name: string }>;
    };
    expect(listed.kind).toBe("list");
    const datasetPath = listed.datasets.find((d) => d.name === "Registrations")!.datasetPath;

    const { dataset: described } = (await cliDataset({ action: "describe", datasetPath })) as {
      dataset: {
        revision: number;
        revisionSha256: string;
        tables: Array<{ fields: Array<{ fieldId: string; name: string }> }>;
        operations: Array<{ operationId: string; kind: string }>;
      };
    };
    const tableSql = (
      JSON.parse(await readFile(join(workspace.rootPath, datasetPath), "utf8")) as {
        tables: Array<{ sqlName: string }>;
      }
    ).tables[0]!.sqlName;
    const nameFieldId = described.tables[0]!.fields.find((f) => f.name === "Name")!.fieldId;
    const createOp = described.operations.find((o) => o.kind === "create")!.operationId;
    await cliDataset({
      action: "invoke",
      datasetPath,
      revision: described.revision,
      revisionSha256: described.revisionSha256,
      operationId: createOp,
      input: { values: { [nameFieldId]: "Ada Lovelace" } },
      idempotencyKey: "inspector-seed-1",
    });

    const sqlCli = (await cliDataset({
      action: "sql",
      datasetPath,
      sql: `SELECT * FROM ${tableSql}`,
    })) as { kind: string; rows: unknown[][]; explain: boolean };
    expect(sqlCli.kind).toBe("sql");
    expect(sqlCli.explain).toBe(false);
    expect(sqlCli.rows).toHaveLength(1);

    const explainCli = (await cliDataset({
      action: "sql",
      datasetPath,
      sql: `SELECT * FROM ${tableSql}`,
      explain: true,
    })) as { kind: string; rows: unknown[][]; explain: boolean };
    expect(explainCli.kind).toBe("sql");
    expect(explainCli.explain).toBe(true);
    expect(explainCli.rows.length).toBeGreaterThan(0);

    await expect(
      cliDataset({ action: "sql", datasetPath, sql: `DELETE FROM ${tableSql}` }),
    ).rejects.toThrow(/read-only SELECT/i);
    await expect(
      cliDataset({ action: "sql", datasetPath, sql: "PRAGMA table_info(sqlite_master)" }),
    ).rejects.toThrow(/read-only SELECT/i);
    await expect(
      cliDataset({ action: "sql", datasetPath, sql: "SELECT * FROM dohc_applied" }),
    ).rejects.toThrow(/read-only SELECT/i);

    const traceCli = (await cliDataset({ action: "trace", datasetPath, limit: 20 })) as {
      kind: string;
      entries: Array<{ operation: string; status: string }>;
    };
    expect(traceCli.kind).toBe("trace");
    expect(traceCli.entries.some((e) => e.status === "ok")).toBe(true);

    await openExplorerHome(page);
    const row = page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`);
    await shown(row);
    await row.click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await shown(review);
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);

    // The app calls the throwing operation through its own channel and learns only that it failed.
    const guestId = (await guestIds(electronApp))[0]!;
    await expect
      .poll(() => inFrame(electronApp, guestId, "!!window.hostPort").catch(() => false))
      .toBe(true);
    const thrown = await inFrame(
      electronApp,
      guestId,
      `new Promise((resolve) => { window.hostPort.onmessage = (event) => resolve(event.data); window.hostPort.postMessage(${JSON.stringify(
        {
          id: "thrown",
          op: "backend.invoke",
          operation: createOperation,
          idempotencyKey: "inspector-thrown-1",
          input: { values: { [nameFieldId]: thrownName } },
        },
      )}); })`,
    );
    expect(thrown).toMatchObject({ id: "thrown", ok: false });
    expect(JSON.stringify(thrown)).not.toMatch(/demo failure|TypeError/);

    const toggle = page.getByTestId("app-view-inspector-toggle");
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("app-inspector-drawer")).toHaveCount(0);

    await toggle.click();
    const drawer = page.getByTestId("app-inspector-drawer");
    await expect(drawer).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(drawer.getByTestId("app-inspector-trace-row").first()).toBeVisible();
    const diagnostic = drawer.getByTestId("app-inspector-trace-diagnostic");
    await expect(diagnostic).toHaveCount(1);
    await expect(diagnostic).toBeVisible();
    await expect(diagnostic).toHaveText("TypeError: demo failure");
    await expect(diagnostic.getByRole("button", { name: "Copy" })).toBeVisible();

    const shotDir = process.env.DOHC_INSPECTOR_SHOT_DIR;
    if (shotDir) await mkdir(shotDir, { recursive: true });

    const traceTab = drawer.getByTestId("app-inspector-tab-trace");
    await traceTab.focus();
    await page.keyboard.press("ArrowRight");
    const sqlInput = drawer.getByTestId("app-inspector-sql-input");
    await expect(sqlInput).toBeVisible();
    await sqlInput.fill(`SELECT * FROM ${tableSql}`);
    await sqlInput.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await expect(drawer.getByTestId("app-inspector-sql-row").first()).toBeVisible();
    await expect(drawer.getByTestId("app-inspector-sql-meta")).toContainText("1 row");
    await expect(drawer).toContainText("Ada Lovelace");

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        async ({ theme, workspaceId }) => {
          document.documentElement.dataset.theme = theme;
          await window.dohcDesktop!.appView({
            action: "colorScheme",
            workspaceId,
            colorScheme: theme,
          });
        },
        { theme, workspaceId },
      );
      if (shotDir) {
        await page.screenshot({ path: join(shotDir, `inspector-sql-${theme}.png`) });
      }
    }

    await drawer.getByTestId("app-inspector-sql-explain").click();
    await expect(drawer.getByTestId("app-inspector-sql-meta")).toContainText("Query plan");
    await expect(drawer.getByTestId("app-inspector-sql-row").first()).toBeVisible();

    await sqlInput.fill(`DELETE FROM ${tableSql}`);
    await drawer.getByTestId("app-inspector-sql-run").click();
    await expect(drawer.getByTestId("app-inspector-sql-error")).toContainText(
      "Only read-only SELECT queries",
    );

    if (shotDir) {
      await drawer.getByTestId("app-inspector-tab-trace").click();
      await expect(drawer.getByTestId("app-inspector-trace-row").first()).toBeVisible();
      await expect(diagnostic).toBeInViewport();
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate(
          async ({ theme, workspaceId }) => {
            document.documentElement.dataset.theme = theme;
            await window.dohcDesktop!.appView({
              action: "colorScheme",
              workspaceId,
              colorScheme: theme,
            });
          },
          { theme, workspaceId },
        );
        await page.screenshot({ path: join(shotDir, `inspector-trace-${theme}.png`) });
      }
    }

    await drawer.getByTestId("app-inspector-tab-trace").focus();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+I" : "Control+Shift+I");
    await expect(drawer).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-view restores an earlier approved app version from Review app without editing workspace files", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWorkspaceFromFirstRun(page, workspace);
    await createFormApp(electronApp, page, workspace);
    const v1 = `document.body.innerHTML = '<main style="padding:24px;font-family:system-ui"><h1>Registrations v1</h1><p>Stable working release</p></main>';`;
    const v2 = `document.body.innerHTML = '<main style="padding:24px;font-family:system-ui"><h1>Registrations v2</h1><p>Experimental update</p></main>';`;
    await writeWorkspaceFiles(workspace, [{ path: `${appRoot}/frontend.js`, contents: v1 }]);

    await openExplorerHome(page);
    await page.locator(`[data-testid="sites-row"][data-root="${appRoot}"]`).click();
    await page.getByTestId("app-view-review").click();
    const review = page.getByTestId("app-publication-dialog");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    await expect
      .poll(async () => {
        const [id] = await guestIds(electronApp);
        return id
          ? inFrame(electronApp, id, "document.querySelector('h1')?.textContent").catch(() => "")
          : "";
      })
      .toBe("Registrations v1");

    await writeWorkspaceFiles(workspace, [{ path: `${appRoot}/frontend.js`, contents: v2 }]);
    await page.getByTestId("app-view-review").click();
    await expect(review).toBeVisible();
    await expect(review.getByTestId("app-publication-approve")).toHaveText("Approve changes");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    await expect
      .poll(async () => {
        const [id] = await guestIds(electronApp);
        return id
          ? inFrame(electronApp, id, "document.querySelector('h1')?.textContent").catch(() => "")
          : "";
      })
      .toBe("Registrations v2");

    await page.getByTestId("app-view-review").click();
    const earlier = review.getByTestId("app-earlier-versions");
    await expect(earlier).toBeVisible();

    const shotDir = process.env.DOHC_ROLLBACK_SHOT_DIR;
    if (shotDir) {
      await mkdir(shotDir, { recursive: true });
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await review.screenshot({
          animations: "disabled",
          path: join(shotDir, `app-rollback-list-${theme}.png`),
        });
      }
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
      });
    }

    await earlier.getByRole("button", { name: "Review" }).click();
    await expect(review.getByText("Restore earlier version")).toBeVisible();
    await expect(review.getByText(/Files in your workspace folder do not change\./)).toBeVisible();

    if (shotDir) {
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await review.screenshot({
          animations: "disabled",
          path: join(shotDir, `app-rollback-review-${theme}.png`),
        });
      }
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
      });
    }

    await expect(review.getByTestId("app-publication-approve")).toHaveText("Restore version");
    await review.getByTestId("app-publication-approve").click();
    await hidden(review);
    await ready(page);
    await expect
      .poll(async () => {
        const [id] = await guestIds(electronApp);
        return id
          ? inFrame(electronApp, id, "document.querySelector('h1')?.textContent").catch(() => "")
          : "";
      })
      .toBe("Registrations v1");

    expect(await readFile(join(workspace.rootPath, appRoot, "frontend.js"), "utf8")).toBe(v2);
    expect(consoleErrors).toEqual([]);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
