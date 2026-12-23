import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { createRecord, editCell, fieldCells } from "./helpers/dataCollection";
import {
  cleanupDesktopWorkspace,
  createCanvasList,
  createTempWorkspace,
  placeCanvasApp,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// One picture of each native widget with work in it, for design passes. Not a
// regression test. Set UI_AUDIT_SHOT_DIR and run
// `pnpm qa:e2e -- --grep "widget lineup"`.
const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set UI_AUDIT_SHOT_DIR to capture the widget lineup");

const PLAN = `# Spring fair

Doors open at nine. Bring change and the blue tablecloth.

- [x] Book the table
- [ ] Print the price list
- [ ] Pack the display
`;
const COUNTER = `<!doctype html><title>Counter</title>
<style>body{font:20px system-ui;display:grid;place-items:center;height:100vh;margin:0}</style>
<button>0</button>
<script>document.querySelector("button").onclick = (event) => { event.target.textContent = +event.target.textContent + 1; };</script>`;

async function blankCanvas(page: Page) {
  await page.getByRole("button", { name: "New canvas", exact: true }).click();
  await expect(page.locator("[data-current-canvas] .cv-welcome")).toBeVisible();
}

test("widget lineup", async () => {
  test.setTimeout(300_000);
  await mkdir(SHOT_DIR, { recursive: true });
  const shoot = async (page: Page, name: string) => {
    await page.mouse.move(2, 2);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), animations: "disabled" });
  };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Spring fair</title><h1>Spring fair</h1><p>12 May</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const site = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Plan.md", contents: PLAN },
      { path: "Prices.csv", contents: "item,price\nPoster,12\nCard,3\nSticker,2\n" },
      { path: "Counter/index.html", contents: COUNTER },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await page.getByRole("button", { name: "Open an existing folder" }).click();

    await blankCanvas(page);
    await shoot(page, "01-blank");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Add to canvas" })).toBeVisible();
    await shoot(page, "02-library");
    await page.keyboard.press("Escape");

    const table = await createCanvasList(page, "Orders");
    for (const name of ["Poster", "Card", "Sticker"]) {
      await createRecord(table, name);
      await page.keyboard.press("Escape");
      await expect((await fieldCells(table, "Name")).filter({ hasText: name })).toHaveCount(1);
    }
    await shoot(page, "03-table");
    await editCell(table, (await fieldCells(table, "Name")).first(), "Big poster");
    await expect(table.getByRole("button", { name: "Undo last edit" })).toBeEnabled();
    await shoot(page, "04-table-edited");
    await table.getByRole("button", { name: "Widget settings", exact: true }).click();
    await expect(page.getByRole("menu").first()).toBeVisible();
    await shoot(page, "05-table-menu");
    await page.keyboard.press("Escape");

    await blankCanvas(page);
    const board = await createCanvasList(page, "Launch", "Board");
    for (const [column, name] of [
      ["To do", "Print the price list"],
      ["Doing", "Pack the display"],
      ["Done", "Book the table"],
    ] as const) {
      await board.getByRole("button", { name: `New record in ${column}`, exact: true }).click();
      const input = board.getByRole("textbox", { name: "Card name" });
      await input.fill(name);
      await input.press("Enter");
      await input.press("Escape");
      await expect(board.getByText(name, { exact: true }).first()).toBeVisible();
    }
    await shoot(page, "06-board");

    await blankCanvas(page);
    const calendar = await createCanvasList(page, "Events", "Calendar");
    await expect(calendar.locator(".rbc-month-view")).toBeVisible();
    await shoot(page, "07-calendar");

    await blankCanvas(page);
    const plan = await placeCanvasFile(page, "Plan.md");
    await expect(plan.getByTestId("markdown-editor")).toContainText("Doors open at nine");
    await shoot(page, "08-note");
    await plan.getByRole("button", { name: "Widget settings", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Export", exact: true })).toBeVisible();
    await shoot(page, "08-note-menu");
    await page.getByRole("menuitem", { name: "Export", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "PDF…", exact: true })).toBeVisible();
    await shoot(page, "08-note-export");
    await page.keyboard.press("Escape");

    await blankCanvas(page);
    const prices = await placeCanvasFile(page, "Prices.csv");
    await expect(prices.getByTestId("csv-cell").first()).toBeVisible();
    await shoot(page, "09-file");
    await prices.getByRole("button", { name: "Widget settings", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "CSV text", exact: true })).toBeVisible();
    await shoot(page, "09-file-menu");
    await page.keyboard.press("Escape");

    await blankCanvas(page);
    const app = await placeCanvasApp(page, "Counter");
    await expect(page.getByText(/^(Checking access…|Opening…)$/)).toHaveCount(0);
    await expect(app.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
    await expect(app.locator("webview")).toHaveCSS("opacity", "1");
    // The app draws in a frame of its own inside the webview.
    await expect
      .poll(() =>
        desktop!.app.evaluate(({ webContents }) =>
          webContents
            .getAllWebContents()
            .find((entry) => entry.getType() === "webview")
            ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc")
            ?.executeJavaScript(
              "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(document.querySelector('button')?.textContent))))",
            ),
        ),
      )
      .toBe("0");
    // Playwright's pictures leave that frame out, so the window takes this one.
    await page.mouse.move(2, 2);
    const png = await desktop.app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage())
        .toPNG()
        .toString("base64"),
    );
    await writeFile(join(SHOT_DIR, "10-app.png"), png, "base64");

    await blankCanvas(page);
    const canvas = page.locator("[data-current-canvas]");
    await canvas.locator(".cv-welcome").getByRole("button", { name: "Room", exact: true }).click();
    await expect(canvas.getByTestId("chats-lane-composer")).toBeVisible();
    await shoot(page, "11-room");

    await blankCanvas(page);
    await page.getByRole("button", { name: "Add", exact: true }).hover();
    await expect(page.getByRole("button", { name: "Browser", exact: true })).toBeVisible();
    await page.screenshot({ path: join(SHOT_DIR, "12-quick-add.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Browser", exact: true }).click();
    await page.getByLabel("Web address").fill(site);
    await shoot(page, "13-browser-form");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByTestId("browser-view-webview")).toBeVisible();
    await shoot(page, "14-browser");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});
