import { expect, type Page } from "@playwright/test";
import type { LaunchedDesktopApp } from "./desktopApp";
import { cameraStill } from "./workspace";
export const guestUrls = (app: LaunchedDesktopApp["app"]) =>
  app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => contents.getType() === "webview")
      .map((contents) => contents.getURL()),
  );
// A real click into the page, as the person makes it.
export async function press(page: Page, app: LaunchedDesktopApp["app"], url: string, id: string) {
  await cameraStill(page);
  const inGuest = (script: string) =>
    app.evaluate(
      ({ webContents }, { url, script }) =>
        webContents
          .getAllWebContents()
          .find((contents) => contents.getType() === "webview" && contents.getURL() === url)
          ?.executeJavaScript(script),
      { url, script },
    );

  await expect
    .poll(() => inGuest("performance.getEntriesByType('paint').length"))
    .toBeGreaterThan(0);
  const at = (await inGuest(
    `(() => { const el = document.getElementById(${JSON.stringify(id)});
            el.scrollIntoView({ block: "nearest" });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth }; })()`,
  )) as { x: number; y: number; width: number };
  const view = await page
    .locator('[data-cv-kind="browser"]')
    .first()
    .getByTestId("browser-view-webview")
    .boundingBox();
  const scale = view!.width / at.width;
  await page.mouse.click(view!.x + at.x * scale, view!.y + at.y * scale);
}
