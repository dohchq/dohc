import { expect, test } from "@playwright/test";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { activityPin } from "../src/testPins";
import { readmeShotsChats, readmeShotsSeed } from "./fixtures/readmeShotsSeed";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const SHOT_DIR = process.env.README_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set README_SHOT_DIR to capture the README screenshots");

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
type Theme = "light" | "dark";

const settledIn = (theme: Theme) =>
  `matchMedia("(prefers-color-scheme: dark)").matches === ${theme === "dark"} &&
  document.getAnimations().every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity)`;

async function setTheme(desktop: Desktop, theme: Theme): Promise<void> {
  // Playwright pins the window's color scheme. The app inside follows the system theme.
  await desktop.page.emulateMedia({ colorScheme: theme });
  await desktop.app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
  }, theme);
  await desktop.page.evaluate(
    (value) => document.documentElement.setAttribute("data-theme", value),
    theme,
  );
  await expect.poll(() => desktop.page.evaluate(settledIn(theme))).toBe(true);
  await expect.poll(() => inApp(desktop, settledIn(theme))).not.toBe("false");
  await desktop.page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

async function inApp(desktop: Desktop, script: string): Promise<string | null> {
  return desktop.app.evaluate(async ({ webContents }, source) => {
    const guest = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === "webview");
    const frame = guest?.mainFrame.framesInSubtree.find((entry) => entry.url === "about:srcdoc");
    return frame ? String(await frame.executeJavaScript(source, true)) : null;
  }, script);
}

async function shoot(desktop: Desktop, name: string): Promise<void> {
  await desktop.page.mouse.move(700, 12);
  for (const theme of ["light", "dark"] as const) {
    await setTheme(desktop, theme);
    // Playwright's screenshot draws an app's frame at the wrong size.
    const png = await desktop.app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0]!.webContents.capturePage();
      return image.toPNG().toString("base64");
    });
    await writeFile(join(SHOT_DIR, `${name}-${theme}.png`), Buffer.from(png, "base64"));
  }
  await setTheme(desktop, "light");
}

test("@readme-shots capture the README screenshots", async () => {
  test.setTimeout(300_000);
  await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  const workspace = { ...temp, rootPath: join(temp.baseDir, "Riverside Pickleball Club") };
  let desktop: Desktop | null = null;
  try {
    await writeWorkspaceFiles(workspace, readmeShotsSeed);
    await cp(
      resolve(desktopRoot, "../../examples/tournament"),
      join(workspace.rootPath, "tournament"),
      {
        recursive: true,
        filter: (source) => basename(source) !== "README.md",
      },
    );
    desktop = await launchDesktopApp({ workspace, switches: ["--force-device-scale-factor=1"] });
    const page = desktop.page;
    await desktop.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.unmaximize();
      window.setContentSize(1600, 1000);
    });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await trustOpenWorkspace(desktop);
    await waitForWorkspaceFile(page, workspaceId, "tournament/app.publish.json");

    await runDohcCli(workspace, [
      "app",
      "stage",
      JSON.stringify({ workspaceId, appRoot: "tournament", agentLabel: "Club agent" }),
      "--as-agent",
    ]);
    await runDohcCli(workspace, [
      "chat",
      "create-group",
      "Charity Open",
      "--purpose",
      "Planning the autumn open",
    ]);
    for (const chat of readmeShotsChats) {
      await runDohcCli(workspace, [
        "chat",
        "post",
        "Charity Open",
        "--title",
        chat.title,
        ...chat.attach.flatMap((path) => ["--attach", path]),
        "--",
        chat.body,
      ]);
    }

    await openExplorerHome(page);
    const row = page.locator('[data-testid="sites-row"][data-root="tournament"]');
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.click();
    await page.getByTestId("app-view-review").click();
    const dialog = page.getByTestId("app-publication-dialog");
    await expect(dialog.getByTestId("staged-app-review-card")).toBeVisible({ timeout: 20_000 });
    await dialog.getByTestId("staged-app-approve").click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(page.getByTestId("app-view-webview")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("app-view-loading")).toHaveCount(0, { timeout: 20_000 });

    const appText = () => inApp(desktop!, "document.body.innerText");
    await expect.poll(appText, { timeout: 30_000 }).toContain("Load the 16-player demo");
    await inApp(
      desktop,
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("16-player demo")).click()`,
    );
    await expect.poll(appText, { timeout: 30_000 }).toContain("LIVE");
    await shoot(desktop, "app");

    await page.getByTestId(activityPin("graph")).click();
    await page.getByTestId("graph-open-tab").click();
    await page.getByTestId("titlebar-primary-sidebar").click();
    const graph = page.getByTestId("editor-group-primary").getByTestId("graph-view");
    await graph.getByTestId("graph-chat-mentions-toggle").click();
    await graph.getByTestId("graph-settings-toggle").click();
    await page.getByRole("switch", { name: "Show each Collection's records" }).click();
    const settings = page.getByTestId("graph-settings");
    if (!(await settings.getByText("New color rule").isVisible()))
      await settings.getByText("Color rules").click();
    for (const folder of [
      "planning/",
      "meetings/",
      "club/",
      "weekly/",
      "events/",
      "Roster/",
      "Sponsors/",
    ]) {
      await settings.getByText("New color rule").click();
      await settings.getByLabel("Color rule search").last().fill(folder);
    }
    await graph.getByTestId("graph-settings-toggle").click();
    await expect(graph).toContainText(/58 items,\s*140 links/, { timeout: 30_000 });
    await expect(graph.locator('canvas[data-settled="true"]')).toBeVisible({ timeout: 30_000 });
    for (let step = 0; step < 3; step += 1) {
      await graph.getByRole("button", { name: "Zoom in" }).click();
    }
    await shoot(desktop, "graph");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
