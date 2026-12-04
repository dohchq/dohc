import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { newApp, planNewApp } from "@dohc/workspace-core/app-source";
import { settingsNavPin } from "../src/testPins";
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

const appRow = (page: Page, root: string) =>
  page.locator(`[data-testid="sites-row"][data-root="${root}"]`);

const appHeading = (app: ElectronApplication) =>
  app.evaluate(async ({ webContents }) => {
    const guests = webContents
      .getAllWebContents()
      .filter(
        (contents) =>
          contents.getType() === "webview" &&
          /^http:\/\/127\.0\.0\.1:\d+\/bootstrap(?:#|$)/.test(contents.getURL()),
      );
    const frames = guests.flatMap((guest) =>
      guest.mainFrame.framesInSubtree.filter((frame) => frame.url === "about:srcdoc"),
    );
    const headings = await Promise.all(
      frames.map((frame) =>
        frame.executeJavaScript("document.querySelector('h1')?.textContent ?? null", true),
      ),
    );
    return headings as (string | null)[];
  });

async function approveAndOpen(page: Page, app: ElectronApplication, heading: string) {
  const shown = (testId: string) => page.getByTestId(testId).filter({ visible: true });
  await expect(shown("app-view-unapproved")).toBeVisible({ timeout: 20_000 });
  await shown("app-view-review").click();
  const review = page.getByTestId("app-publication-dialog");
  await expect(review.getByTestId("app-publication-approve")).toBeEnabled({ timeout: 60_000 });
  await review.getByTestId("app-publication-approve").click();
  await expect(review).toBeHidden();
  await expect(shown("app-view-webview")).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => appHeading(app).catch(() => []), { timeout: 30_000 }).toContain(heading);
}

// An empty workspace offers an app and an agent first: Connect an agent opens
// agent settings, and New app from the start surface or the Explorer writes
// the same starter app an agent's dohc_create_app writes.
test("an empty workspace makes apps that open, and points to agent settings", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const shot = (name: string) => test.info().outputPath(`${name}.png`);
  try {
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await openExplorerHome(page);

    const start = page.getByTestId("start-surface");
    await expect(start.getByRole("button", { name: "Connect an agent" })).toBeVisible();
    await expect(page.getByTestId("explorer-apps-new")).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: shot("empty-workspace") });

    await start.getByRole("button", { name: "Connect an agent" }).click();
    await expect(page.getByTestId(settingsNavPin("agents"))).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.getByRole("button", { name: "Close settings" }).click();

    await start.getByRole("button", { name: "App", exact: true }).click();
    const first = newApp([]);
    const row = appRow(page, first.root);
    await expect(row).toContainText("New app", { timeout: 20_000 });
    const plan = planNewApp({ appRoot: first.root, title: first.title, folder: "missing" });
    if (!plan.ok) throw new Error(plan.reason);
    for (const file of plan.files) {
      expect(await readFile(join(temp.rootPath, file.path), "utf8")).toBe(file.content);
    }
    await approveAndOpen(page, desktop.app, first.title);
    await page.screenshot({ path: shot("first-app-open") });

    await row.hover();
    await page.getByRole("button", { name: "Pin to sidebar" }).click();
    const pinned = page.getByTestId("activity-pinned-app");
    await expect(pinned).toHaveAccessibleName("New app");

    // Rename in Home changes the name the Apps list shows, to any text, and
    // leaves the app's folder where it is.
    const name = "Trip Planner: Q3/Q4 ✈️";
    await row.focus();
    await page.keyboard.press("F2");
    const rename = page.getByRole("textbox", { name: "New name" });
    await expect(rename).toHaveValue("New app");
    await rename.fill(name);
    await rename.press("Enter");
    await expect(row).toContainText(name, { timeout: 20_000 });
    await expect(row).toBeFocused();
    await expect(page.getByTestId("editor-tabs").getByRole("tab", { name })).toBeVisible();
    await expect(
      page
        .getByTestId("site-preview-page")
        .filter({ visible: true })
        .getByTitle(name, { exact: true }),
    ).toBeVisible();
    await expect(pinned).toHaveAccessibleName(name);
    expect(
      JSON.parse(await readFile(join(temp.rootPath, first.root, "dohc.json"), "utf8")),
    ).toEqual({ title: name });
    await page.screenshot({ path: shot("first-app-renamed") });

    await page.getByTestId("explorer-apps-add").dblclick();
    const second = newApp([first.root]);
    await expect(appRow(page, second.root)).toContainText("New app 2", { timeout: 20_000 });
    await expect(page.getByTestId("sites-row")).toHaveCount(2);
    await approveAndOpen(page, desktop.app, second.title);
    await expect(page.getByText("dohc could not create an app.")).toHaveCount(0);
    await page.screenshot({ path: shot("second-app-open") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an app folder an earlier build named New app opens once renamed", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const shot = (name: string) => test.info().outputPath(`${name}.png`);
  try {
    const earlier = planNewApp({ appRoot: "New app", folder: "missing" });
    if (!earlier.ok) throw new Error(earlier.reason);
    await writeWorkspaceFiles(
      temp,
      earlier.files.map((file) => ({ path: file.path, contents: file.content })),
    );
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await openExplorerHome(page);

    await appRow(page, "New app").click();
    await page.getByTestId("app-view-review").filter({ visible: true }).click();
    const review = page.getByTestId("app-publication-dialog");
    await expect(review.getByRole("alert")).toContainText(
      "Rename the folder New app without spaces or symbols, such as new-app",
      { timeout: 60_000 },
    );
    await expect(review.getByTestId("app-publication-approve")).toBeDisabled();
    await page.screenshot({ path: shot("earlier-app-review") });
    await review.getByRole("button", { name: "Close", exact: true }).click();
    await expect(review).toBeHidden();

    await showExplorerFiles(page);
    await explorerRow(page, "New app").click();
    await explorerRow(page, "New app").press("F2");
    const rename = page.getByRole("textbox", { name: "New name" });
    await rename.fill("new-app");
    await rename.press("Enter");
    await expect(explorerRow(page, "new-app")).toBeVisible({ timeout: 20_000 });
    await openExplorerHome(page);
    await appRow(page, "new-app").click({ timeout: 20_000 });
    await approveAndOpen(page, desktop.app, "New app");
    await page.screenshot({ path: shot("earlier-app-open") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
