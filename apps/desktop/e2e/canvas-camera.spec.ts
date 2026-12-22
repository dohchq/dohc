import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { cameraStill, cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

type Camera = { x: number; y: number; zoom: number };

const camera = (page: Page): Promise<Camera> =>
  page.locator("[data-current-canvas] .cv-plane").evaluate((plane) => {
    const m = new DOMMatrix(getComputedStyle(plane).transform);
    return { x: m.e, y: m.f, zoom: m.a };
  });

// The camera on every frame while `act` runs and until the canvas is still.
async function frames(page: Page, act: () => Promise<unknown>): Promise<Camera[]> {
  await page.evaluate(() => {
    const plane = document.querySelector("[data-current-canvas] .cv-plane")!;
    const seen: Camera[] = [];
    const recorder = { seen, on: true };
    Object.assign(window, { cameraRecorder: recorder });
    const next = () => {
      const m = new DOMMatrix(getComputedStyle(plane).transform);
      seen.push({ x: m.e, y: m.f, zoom: m.a });
      if (recorder.on) requestAnimationFrame(next);
    };
    requestAnimationFrame(next);
  });
  await act();
  await cameraStill(page);
  return page.evaluate(() => {
    const { cameraRecorder } = window as unknown as {
      cameraRecorder: { seen: Camera[]; on: boolean };
    };
    cameraRecorder.on = false;
    return cameraRecorder.seen;
  });
}

test("@canvas-camera zooming glides, letting go of a pan coasts, and any press or scroll stops it", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Tall</title><div style='height:9000px'>Tall</div>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    await button("Add").hover();
    await button("Browser").click();
    await page.getByLabel("Web address").fill(address);
    await button("Open").click();
    const web = page.getByTestId("browser-view-webview");
    await expect(web).toBeVisible();
    await expect(page.locator('[data-cv-kind="browser"]').getByLabel("Web address")).toHaveValue(
      `http://${address}/`,
    );
    await cameraStill(page);

    // Two quick presses add up, and the zoom passes through the sizes in between.
    const start = await camera(page);
    const zooming = await frames(page, async () => {
      await button("Zoom out").click();
      await button("Zoom out").click();
    });
    const zoomed = await camera(page);
    expect(zoomed.zoom).toBeCloseTo(start.zoom / 1.44, 2);
    expect(
      new Set(
        zooming
          .map((c) => c.zoom)
          .filter((zoom) => zoom < start.zoom - 0.001 && zoom > zoomed.zoom + 0.001),
      ).size,
    ).toBeGreaterThan(2);

    // Empty paper under the bottom left of the canvas.
    const stage = (await page.locator("[data-current-canvas] .cv-stage").boundingBox())!;
    const paper = { x: stage.x + stage.width * 0.12, y: stage.y + stage.height * 0.7 };
    // Moves the canvas right and lets go, still moving unless it pauses first. Returns where it let go. Each event says
    // when it happened, so a slow computer can't turn a flick into a pause.
    const input = await page.context().newCDPSession(page);
    const pan = async (pause = 8) => {
      const from = await camera(page);
      await page.mouse.move(paper.x, paper.y);
      let at = Date.now();
      const send = (
        type: "mousePressed" | "mouseMoved" | "mouseReleased",
        x: number,
        wait: number,
      ) =>
        input.send("Input.dispatchMouseEvent", {
          type,
          x: paper.x + x,
          y: paper.y,
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: type === "mouseMoved" ? 0 : 1,
          timestamp: (at += wait) / 1000,
        });
      await send("mousePressed", 0, 0);
      for (let i = 1; i <= 6; i++) await send("mouseMoved", i * 14, 16);
      await send("mouseReleased", 6 * 14, pause);
      return from.x + 6 * 14;
    };

    // A pause before letting go leaves the canvas exactly there.
    const paused = await pan(200);
    await cameraStill(page);
    expect((await camera(page)).x).toBeCloseTo(paused, 1);

    // Without one the canvas keeps going the same way and slows to a stop.
    const flickThen = async (act?: () => Promise<unknown>) => {
      await button("Fit to canvas").click();
      await cameraStill(page);
      let released = 0;
      const seen = await frames(page, async () => {
        released = await pan();
        await page.waitForFunction((x) => {
          const plane = document.querySelector("[data-current-canvas] .cv-plane")!;
          return new DOMMatrix(getComputedStyle(plane).transform).e > x;
        }, released + 5);
        await act?.();
      });
      const coast = [...new Set(seen.map((c) => c.x).filter((x) => x > released))];
      expect(coast.every((x, i) => !i || x > coast[i - 1]!)).toBe(true);
      // How far the last frame moved: next to nothing on its own, a real step when something stops it.
      return { coast, last: coast.at(-1)! - (coast.at(-2) ?? released) };
    };
    const free = await flickThen();
    expect(free.coast.length).toBeGreaterThan(5);
    expect(free.last).toBeLessThan(1);

    // A double-click whose first press catches the canvas stops it and makes no note.
    const pressed = await flickThen(() => page.mouse.dblclick(paper.x, paper.y));
    expect(pressed.last).toBeGreaterThan(1);
    await expect(page.locator("[data-current-canvas] .cv-card")).toHaveCount(1);

    // So does scrolling over the page in a widget. Chromium may keep that one from the page, which scrolls again after.
    const wheeled = await flickThen(async () => {
      const box = (await web.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 240);
    });
    expect(wheeled.last).toBeGreaterThan(1);
    const scrolled = () =>
      web.evaluate((view: Electron.WebviewTag) => view.executeJavaScript("scrollY"));
    const before = await scrolled();
    await page.mouse.wheel(0, 240);
    await expect.poll(scrolled).toBeGreaterThan(before);

    // Leaving in the middle of a zoom keeps where it was going.
    const left = await camera(page);
    await button("Zoom in").click();
    await button("New canvas").click();
    await expect(page.locator("[data-current-canvas] .cv-card")).toHaveCount(0);
    await page.locator(".cv-tabs button:not([aria-current])").click();
    await expect(page.locator("[data-current-canvas] .cv-card")).toHaveCount(1);
    expect((await camera(page)).zoom).toBeCloseTo(left.zoom * 1.2, 2);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});
