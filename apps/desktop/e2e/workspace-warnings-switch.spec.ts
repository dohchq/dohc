import { expect, test, type Page } from "@playwright/test";
import { settingsNavPin } from "../src/testPins";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  openSettings,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceReady,
} from "./helpers/workspace";

// A workspace's standing warnings outlive a switch: each workspace toasts its
// own once, a switch back files the rows without a toast, and a dismissed row
// stays gone. The shell remounts on every switch, so this is the path that
// proves the warnings' memory lives outside it.

const A = "warnings-switch-a";
const B = "warnings-switch-b";
const CLOUD = "This workspace is inside OneDrive";
const SHARE = "This workspace is on a network share";

async function switchTo(page: Page, workspaceId: string): Promise<void> {
  await page.getByTestId("workspace-switcher").click();
  await page
    .locator(`[data-testid="workspace-switcher-option"][data-workspace-id="${workspaceId}"]`)
    .getByRole("button")
    .click();
  await waitForWorkspaceReady(page);
}

async function useTheme(page: Page, theme: "Light" | "Dark"): Promise<void> {
  await openSettings(page);
  await page.getByTestId(settingsNavPin("appearance")).click();
  await page.getByRole("radio", { name: theme, exact: true }).click();
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());
}

test("@workspace-warnings-switch a workspace's warnings return quietly after a switch and stay dismissed", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  const other = await createSiblingWorkspaceDir(temp, "workspace-b");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, A);
    await seedWorkspaceManifest(other, B);
    await seedWorkspaceRegistry(temp, [
      { workspaceId: A, rootPath: temp.rootPath },
      { workspaceId: B, rootPath: other.rootPath },
    ]);
    desktop = await launchDesktopApp({
      workspace: temp,
      env: { DOHC_TEST_CLOUD_SYNC_FOLDER: "OneDrive", DOHC_TEST_NETWORK_SHARE: "1" },
    });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const toast = (title: string) =>
      page.getByTestId("workspace-shell-notice").filter({ hasText: title });
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    const row = (title: string) => notices.locator("[data-notice-row]").filter({ hasText: title });

    // The shell shows one workspace toast at a time; the cloud warning is
    // filed last, so it holds the toast and the network share waits in Notices.
    await expect(toast(CLOUD)).toBeVisible();
    for (const theme of ["Light", "Dark"] as const) {
      await useTheme(page, theme);
      await page.getByTestId("notice-center-toggle").click();
      await expect(row(CLOUD)).toHaveCount(1);
      await expect(row(SHARE)).toHaveCount(1);
      await notices.screenshot({
        path: test.info().outputPath(`workspace-warnings-${theme.toLowerCase()}.png`),
      });
      await page.keyboard.press("Escape");
    }

    // The other workspace hears its own warnings; back here, the rows return
    // without a toast.
    await switchTo(page, B);
    await expect(toast(CLOUD)).toBeVisible();
    await switchTo(page, A);
    await page.getByTestId("notice-center-toggle").click();
    await expect(row(CLOUD)).toHaveCount(1);
    await expect(row(SHARE)).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(toast(CLOUD)).toHaveCount(0);
    await expect(toast(SHARE)).toHaveCount(0);

    // A dismissed row stays gone across a switch away and back.
    await page.getByTestId("notice-center-toggle").click();
    await row(CLOUD).getByRole("button", { name: "Dismiss notice", exact: true }).click();
    await expect(row(CLOUD)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await switchTo(page, B);
    await switchTo(page, A);
    await page.getByTestId("notice-center-toggle").click();
    await expect(row(SHARE)).toHaveCount(1);
    await expect(row(CLOUD)).toHaveCount(0);
    await notices.screenshot({
      path: test.info().outputPath("workspace-warnings-after-dismiss-dark.png"),
    });
    // Copy in a row's Details puts its report on the clipboard.
    await row(SHARE).getByRole("button", { name: "Details", exact: true }).click();
    await row(SHARE).getByRole("button", { name: "Copy details", exact: true }).click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toContain("network-share");
    await page.keyboard.press("Escape");
    await expect(toast(CLOUD)).toHaveCount(0);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
