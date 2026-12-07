import { desktopPins, settingsNavPin } from "../src/testPins";
import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  openSettings,
} from "./helpers/workspace";

test("@notices-layout workspace fills the window and Notices opens from the title bar", async () => {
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
            bell: bounds("notice-center-toggle"),
            settings: bounds(pins.settings),
            group: bounds("titlebar-right-group"),
            width: innerWidth,
            height: innerHeight,
          };
        },
        { settings: desktopPins.titlebarSettings },
      );
      expect(geometry.workbench.bottom).toBe(geometry.height);
      // The bell sits in the title bar's right group, just before Settings.
      expect(geometry.bell.right).toBeLessThanOrEqual(geometry.settings.left);
      expect(geometry.bell.left).toBeGreaterThanOrEqual(geometry.group.left);
      expect(geometry.bell.top).toBeGreaterThanOrEqual(geometry.group.top);
      expect(geometry.bell.bottom).toBeLessThanOrEqual(geometry.group.bottom);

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
      // It opens downward, below the title bar, and stays inside the window.
      expect(panel!.y).toBeGreaterThanOrEqual(geometry.bell.bottom);
      expect(panel!.x).toBeGreaterThanOrEqual(0);
      expect(panel!.x + panel!.width).toBeLessThanOrEqual(geometry.width);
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
