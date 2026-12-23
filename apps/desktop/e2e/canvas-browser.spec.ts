import { expect, test, type Locator, type Page } from "@playwright/test";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { waitForVisibleAnimations } from "./helpers/animations";
import { cameraStill, cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

const pages: Record<string, string> = {
  "/": `<title>Home</title><p>Hello from home</p><a id="next" href="/next">Next</a>
    <a id="beside" href="/beside" target="_blank" style="display:block;padding:24px">Beside</a>`,
  "/next": "<title>Next</title><p>The next page</p>",
  "/beside": "<title>Beside *@here*</title><p>Opened beside</p>",
  // No title, so Chromium names the page after its address.
  "/untitled": `<p>No title</p><a id="alt" href="/next?token=sib#f" style="display:block;padding:24px">Alt</a>`,
  "/long": "<title>Long</title><p>A long address</p>",
};

async function serve() {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    const body = pages[new URL(request.url ?? "", "http://localhost").pathname];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    response.end(body ? "<!doctype html>" + body : "Not found");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { hits, server, base };
}

const currentRoom = (page: Page) => page.locator("[data-current-canvas] [data-canvas-room]");

// The whole card lies inside the window.
async function onscreen(page: Page, card: Locator) {
  const box = (await card.boundingBox())!;
  const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
}

test("@canvas-browser a web page works on the canvas and waits to be opened after reopening", async () => {
  const { hits, server, base } = await serve();
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const guests = () =>
      app.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((contents) => contents.getType() === "webview")
          .map((contents) => contents.getURL()),
      );
    const inGuest = (url: string, script: string) =>
      app.evaluate(
        ({ webContents }, { url, script }) =>
          webContents
            .getAllWebContents()
            .find((contents) => contents.getType() === "webview" && contents.getURL() === url)
            ?.executeJavaScript(script),
        { url, script },
      );

    await button("Open an existing folder").click();
    await button("New canvas").click();
    await button("Add").hover();
    await button("Browser").click();
    await page.getByLabel("Web address").fill(base.replace("http://", ""));
    await button("Open").click();
    const cards = page.locator('[data-cv-kind="browser"]');
    const first = cards.first();
    const address = first.getByLabel("Web address");
    // A browser placed by hand starts at once.
    await expect(first.getByTestId("browser-view-webview")).toBeVisible();
    await expect.poll(guests).toEqual([base + "/"]);
    await expect(address).toHaveValue(base + "/");

    // A press the page sees as a person's, so Chromium keeps the entry it leaves in history.
    const press = async (url: string, id: string) => {
      await cameraStill(page);
      // Chromium drops a press on a page that has not painted yet.
      await expect
        .poll(() => inGuest(url, "performance.getEntriesByType('paint').length"))
        .toBeGreaterThan(0);
      const view = await first.getByTestId("browser-view-webview").boundingBox();
      const link = (await inGuest(
        url,
        `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth }; })()`,
      )) as { x: number; y: number; width: number };
      const scale = view!.width / link.width;
      await page.mouse.click(view!.x + link.x * scale, view!.y + link.y * scale);
    };
    await press(base + "/", "next");
    await expect(address).toHaveValue(base + "/next");
    await first.getByRole("button", { name: "Back" }).click();
    await expect(address).toHaveValue(base + "/");
    await first.getByRole("button", { name: "Forward" }).click();
    await expect(address).toHaveValue(base + "/next");
    await first.getByRole("button", { name: "Back" }).click();
    await expect(address).toHaveValue(base + "/");

    // A link the page opens in a new tab opens on a browser beside it, which loads at once.
    await press(base + "/", "beside");
    await expect(cards).toHaveCount(2);
    await expect.poll(async () => (await guests()).sort()).toEqual([base + "/", base + "/beside"]);
    await expect(cards.nth(1).getByLabel("Web address")).toHaveValue(base + "/beside");
    // The camera brings the page it opened into view.
    await expect.poll(() => onscreen(page, cards.nth(1))).toBe(true);

    await desktop.close();
    desktop = null;
    const before = hits.length;
    desktop = await launchDesktopApp({ workspace });
    const again = desktop.page;
    const reopened = again.locator('[data-cv-kind="browser"]');
    // Reopened pages wait behind a cover and reach no server until opened.
    await expect(reopened.getByTestId("browser-open")).toHaveCount(2);
    await expect(desktop.page.getByTestId("browser-view-webview")).toHaveCount(0);
    expect(hits.length).toBe(before);
    // The camera is where it was left, on the page opened beside.
    await reopened.nth(1).getByTestId("browser-open").click();
    await expect(reopened.nth(1).getByTestId("browser-view-webview")).toBeVisible();
    await expect.poll(() => hits.slice(before)).toContain("/beside");
    await expect(reopened.first().getByTestId("browser-open")).toBeAttached();
    const beside = reopened.nth(1);

    // Clip to Note writes a note beside the page that cites it, its words as plain text.
    await beside.getByRole("button", { name: "Widget settings" }).click();
    await again.getByRole("menuitem", { name: "Clip to note" }).click();
    const folder = (await readdir(workspace.rootPath)).find((name) => name.startsWith("canvas-"))!;
    await expect
      .poll(() =>
        readFile(join(workspace.rootPath, folder, "Beside @here.md"), "utf8").catch(() => ""),
      )
      .toBe(`# Beside \\*\\@here\\*\n\nSource: <${base}/beside>\n`);
    const note = again.locator('[data-cv-kind="file"]', { hasText: "Beside" });
    await expect(note).toBeVisible();
    await expect.poll(() => onscreen(again, note)).toBe(true);

    // Add to Room draft fills the composer, names no one and sends nothing.
    await again.keyboard.press("Escape");
    await beside.getByRole("button", { name: "Widget settings" }).click();
    await again.getByRole("menuitem", { name: "Add to Room draft" }).click();
    const composer = currentRoom(again).getByTestId("chats-lane-composer");
    await expect
      .poll(() =>
        composer.evaluate((element) =>
          element instanceof HTMLTextAreaElement ? element.value : element.textContent,
        ),
      )
      .toBe(`> Beside *@\u2060here* · ${base}/beside`);
    // The only copy in the Room is the unsent one in its composer.
    await expect(currentRoom(again).getByText("Beside *")).toHaveCount(1);
    await expect(composer.getByText("Beside *")).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});

test("@canvas-browser reusing a browser reveals its cover on a zoomed canvas", async () => {
  const { server, base } = await serve();
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    for (let i = 0; i < 7; i++) await button("Zoom in").click();
    await expect(page.locator("#cv-reset")).toHaveText("300%");
    await cameraStill(page);
    // Far enough that the Room and the new browser can't fit together even at 10%.
    await page.locator("[data-current-canvas] .cv-stage").dispatchEvent("wheel", { deltaX: 90000 });
    await button("New canvas").click();
    await expect(page.locator("#cv-reset")).toHaveText("100%");
    await button("Add").hover();
    await button("Browser").click();
    await page.getByLabel("Web address").fill(base);
    await button("Open").click();
    const browser = page.locator('[data-current-canvas] [data-cv-kind="browser"]');
    await expect(browser.getByTestId("browser-view-webview")).toBeVisible();
    const other = page.locator(".cv-tabs button:not([aria-current])");
    await cameraStill(page);
    const grip = (await browser.locator(".cv-grip").boundingBox())!;
    const tab = (await other.boundingBox())!;
    await page.mouse.move(grip.x + 20, grip.y + 12);
    await page.mouse.down();
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2, { steps: 12 });
    await expect(other).toHaveAttribute("data-cv-reuse", "");
    await page.mouse.up();
    await expect(page.getByTestId("workspace-shell-notice")).toContainText("Added to");
    await other.click();
    await expect(browser.getByTestId("browser-open")).toBeVisible();
    await expect(browser.getByTestId("browser-view-webview")).toHaveCount(0);
    await expect.poll(() => onscreen(page, browser)).toBe(true);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});

test("@canvas-browser opens sign-in addresses in full but saves them without their secrets", async () => {
  const { server, base } = await serve();
  const host = base.replace("http://", "");
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const guests = () =>
      app.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((contents) => contents.getType() === "webview")
          .map((contents) => contents.getURL()),
      );
    const add = page.locator(".cv-list-form");
    const open = async (url: string) => {
      await button("Add").hover();
      await button("Browser").click();
      await add.getByLabel("Web address").fill(url);
      await add.getByRole("button", { name: "Open", exact: true }).click();
    };
    await button("Open an existing folder").click();
    await button("New canvas").click();
    const cards = page.locator('[data-cv-kind="browser"]');

    // The page opens at its whole address. Its title, made from that address, shows only the host.
    await open(base + "/untitled?token=secret#frag");
    await expect.poll(guests).toEqual([base + "/untitled?token=secret#frag"]);
    await expect(cards.first()).toContainText(host);
    await expect(cards.first()).not.toContainText("secret");

    // Alt with a click opens the link beside the page rather than downloading it.
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    // Chromium drops a press on a page that has not painted yet.
    await expect
      .poll(() =>
        app.evaluate(({ webContents }) =>
          webContents
            .getAllWebContents()
            .find((contents) => contents.getType() === "webview")
            ?.executeJavaScript("performance.getEntriesByType('paint').length"),
        ),
      )
      .toBeGreaterThan(0);
    const view = await cards.first().getByTestId("browser-view-webview").boundingBox();
    const link = (await app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getType() === "webview")!
        .executeJavaScript(
          `(() => { const r = document.getElementById("alt").getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth }; })()`,
        ),
    )) as { x: number; y: number; width: number };
    const scale = view!.width / link.width;
    await page.keyboard.down("Alt");
    await page.mouse.click(view!.x + link.x * scale, view!.y + link.y * scale);
    await page.keyboard.up("Alt");
    await expect(cards).toHaveCount(2);
    await expect
      .poll(async () => (await guests()).sort())
      .toEqual([base + "/next?token=sib#f", base + "/untitled?token=secret#frag"]);
    await expect(cards.first().getByLabel("Web address")).toHaveValue(
      base + "/untitled?token=secret#frag",
    );
    await expect(page.getByText(/did not download/)).toHaveCount(0);
    await expect.poll(() => onscreen(page, cards.nth(1))).toBe(true);

    const long = base + "/long?q=" + "a".repeat(1950 - (base + "/long?q=").length);
    await open(long);
    await expect(cards).toHaveCount(3);
    await expect(page.locator(".cv-saving")).toBeEmpty();

    const folder = (await readdir(workspace.rootPath)).find((name) => name.startsWith("canvas-"))!;
    const file = join(workspace.rootPath, folder, "canvas.dohc.json");
    const saved = async () =>
      (JSON.parse(await readFile(file, "utf8")) as { cards: { browser?: { url: string } }[] }).cards
        .flatMap((card) => (card.browser ? [card.browser.url] : []))
        .sort();
    await expect.poll(saved).toEqual([long, base + "/next", base + "/untitled"]);
    const text = await readFile(file, "utf8");
    for (const secret of ["token", "secret", "sib", "frag", "#"])
      expect(text).not.toContain(secret);

    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    const reopened = desktop.page.locator('[data-cv-kind="browser"]');
    await expect(reopened.getByTestId("browser-open")).toHaveCount(3);
    const index = await reopened.evaluateAll((all) =>
      all.findIndex((card) => card.textContent?.includes("/long?q=")),
    );
    // Once open, the address is the bar's value rather than text, so the card is found by place.
    const longCard = reopened.nth(index);
    const start = longCard.getByTestId("browser-open");
    // A long address scrolls inside its cover and leaves Open in reach.
    await expect(start).toBeVisible();
    await cameraStill(desktop.page);
    const card = (await longCard.boundingBox())!;
    const box = (await start.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(card.y + card.height);
    await start.click();
    await expect(longCard.getByTestId("browser-view-webview")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});
