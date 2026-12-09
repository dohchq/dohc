import { activityPin, desktopPins, settingsNavPin } from "../src/testPins";
import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  openSettings,
} from "./helpers/workspace";

test("@notices-layout workspace fills the window and Notices opens from the activity rail", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const startedAt = performance.now();
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true");
    const readyMs = performance.now() - startedAt;
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(1000, 650),
    );
    await page.emulateMedia({ reducedMotion: "reduce" });

    for (const theme of ["Light", "Dark"] as const) {
      await openSettings(page);
      await page.getByTestId(settingsNavPin("appearance")).click();
      await page.getByRole("radio", { name: theme, exact: true }).click();
      await page.getByRole("button", { name: "Close settings" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());

      const geometry = await page.evaluate(
        (pins) => {
          const bounds = (id: string) =>
            document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().toJSON();
          return {
            workbench: bounds("workspace-workbench"),
            rail: bounds(pins.rail),
            bell: bounds("notice-center-toggle"),
            settings: bounds(pins.settings),
            width: innerWidth,
            height: innerHeight,
          };
        },
        { rail: desktopPins.activityBar, settings: activityPin("settings") },
      );
      expect(geometry.workbench.bottom).toBe(geometry.height);
      expect(geometry.workbench.left).toBeGreaterThanOrEqual(geometry.rail.right - 1);
      // The bell sits at the foot of the rail, just above Settings.
      expect(geometry.bell.bottom).toBeLessThanOrEqual(geometry.settings.top);
      expect(geometry.bell.left).toBeGreaterThanOrEqual(geometry.rail.left);
      expect(geometry.bell.right).toBeLessThanOrEqual(geometry.rail.right);

      const bell = page.getByTestId("notice-center-toggle");
      await bell.focus();
      await expect(bell).toBeFocused();
      const openedAt = performance.now();
      await page.keyboard.press("Enter");
      const notices = page.getByRole("dialog", { name: "Notices", exact: true });
      await expect(notices).toBeVisible();
      const openMs = performance.now() - openedAt;
      const panel = await notices.boundingBox();
      expect(panel).not.toBeNull();
      // It opens beside the rail and stays inside the window.
      expect(panel!.x).toBeGreaterThanOrEqual(geometry.rail.right);
      expect(panel!.x + panel!.width).toBeLessThanOrEqual(geometry.width);
      expect(panel!.y).toBeGreaterThanOrEqual(0);
      expect(panel!.y + panel!.height).toBeLessThanOrEqual(geometry.height);
      await page.screenshot({ path: test.info().outputPath(`notices-${theme.toLowerCase()}.png`) });
      await page.keyboard.press("Escape");
      await expect(notices).toHaveCount(0);
      await expect(bell).toBeFocused();
      await test.info().attach(`timing-${theme}`, {
        body: JSON.stringify({ readyMs, openMs }),
        contentType: "application/json",
      });
    }
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
