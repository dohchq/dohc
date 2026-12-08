import { expect, test, type Locator, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import type { OwnerAppPublicationRequest } from "@dohc/cli/app-publication";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const SHOT_DIR = process.env.DOHC_PROOF_SCREENSHOT_DIR ?? "";

const publish = (page: Page, request: OwnerAppPublicationRequest) =>
  page.evaluate((input) => window.dohcDesktop!.publishOwnerApp(input), request);

async function shoot(page: Page, target: Locator, name: string) {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  await page.mouse.move(0, 0);
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    await waitForVisibleAnimations(page);
    await target.screenshot({ path: join(SHOT_DIR, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
}

test("@app-work-summary the window approves an app that reads the work summary, and only the window turns it on", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "island/app.publish.json",
        contents: JSON.stringify({
          entryPath: "main.ts",
          inputs: ["main.ts"],
          packageMap: {},
          workSummary: true,
        }),
      },
      { path: "island/main.ts", contents: 'document.body.textContent = "Island";' },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, "island/app.publish.json");

    const agent = sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "appPublication",
        args: {
          cwd: workspace.rootPath,
          actor: "agent",
          request: { action: "prepareLocal", workspaceId, appRoot: "island" },
        },
      },
      { stateDir: workspace.homeDir },
    );
    await expect(agent).rejects.toThrow("Approve it in the dohc window");

    await openExplorerHome(page);
    await page.locator('[data-testid="sites-row"][data-root="island"]').click();
    await page
      .getByTestId("site-preview-page")
      .getByRole("button", { name: "Review and open app", exact: true })
      .click();
    const dialog = page.getByTestId("app-publication-dialog");
    const row = dialog.getByTestId("app-access-work-summary");
    await expect(row).toContainText("Work summary");
    await expect(row.getByRole("switch")).toHaveCount(0);
    await expect(dialog.getByTestId("app-access-boundary")).toHaveText(
      "No workspace files. It can see a daily work summary once you turn it on.",
    );
    await shoot(page, dialog.getByTestId("app-access"), "work-summary-review");
    await dialog.getByTestId("app-publication-approve").click();
    await expect(dialog).toBeHidden();

    const listed = async () => {
      const page_ = await publish(page, { action: "listLocal", workspaceId, appRoot: "island" });
      if (page_.kind !== "localListed") throw new Error("Expected the approved app.");
      return page_.publications.find((value) => value.active)?.workSummary;
    };
    expect(await listed()).toEqual({ on: false });

    await page.getByTestId("app-view-review").filter({ visible: true }).click();
    const toggle = row.getByRole("switch", { name: "Work summary" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await shoot(page, dialog.getByTestId("app-access"), "work-summary-off");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(await listed()).toEqual({ on: true });
    await shoot(page, dialog.getByTestId("app-access"), "work-summary-on");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(await listed()).toEqual({ on: false });
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
