import { askInRoom } from "./helpers/agentTools";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceReady,
} from "./helpers/workspace";

const HOME = "room-browser-home";
const ROOM_ONLY = "Ask a local agent in a private canvas Room to do this.";
// Set to a file path to keep a picture of the agent's page on the canvas.
const PICTURE = process.env.DOHC_ROOM_BROWSER_PICTURE;

async function listen(handler: RequestListener) {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { hits, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const room = (page: Page) => page.locator("[data-current-canvas] [data-canvas-room]");

async function say(page: Page, prompt: string, answer: string) {
  const box = room(page).getByTestId("chats-lane-composer");
  await askInRoom(room(page));
  await box.fill(prompt);
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(room(page)).toContainText(new RegExp(`Fixture failed|${answer}`), {
    timeout: 90_000,
  });
  await expect(room(page)).not.toContainText("Fixture failed", { timeout: 100 });
}

/** The area two widgets share, measured in one frame so a moving camera can't skew it. */
async function overlap(one: Locator, two: Locator) {
  const other = await two.elementHandle();
  return one.evaluate((element, against) => {
    const [a, b] = [element, against!].map((e) => e.getBoundingClientRect());
    const width = Math.min(a!.right, b!.right) - Math.max(a!.left, b!.left);
    const height = Math.min(a!.bottom, b!.bottom) - Math.max(a!.top, b!.top);
    return Math.max(0, width) * Math.max(0, height);
  }, other);
}

test("@canvas-room-browser a Room agent uses a canvas web page through the CLI and MCP", async () => {
  test.setTimeout(240_000);
  // Stands for a dohc server this person syncs a workspace with.
  const dohc = await listen((_request, response) => response.end("<title>dohc</title>Files"));
  const shop = await listen((_request, response) =>
    response.end(`<!doctype html><title>Corner shop</title>
      <main style="font:20px system-ui;padding:32px"><h1>Corner shop</h1><p>Seed packets, 3 for $5</p>
      <button onclick="out.textContent='Thanks for buying'" style="font:inherit">Buy</button>
      <p id="out"></p></main>`),
  );
  const workspace = await createTempWorkspace();
  const synced = await createSiblingWorkspaceDir(workspace, "synced");
  const fixture = resolve(desktopRoot, "e2e/fixtures/roomBrowser.mjs");
  const agent = {
    name: "Nova",
    hue: "olive",
    launch: { command: `node "${fixture}"` },
    changesFiles: true,
    enabled: true,
    timeoutMinutes: 5,
  };
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(workspace, HOME);
    await seedWorkspaceManifest(synced, "room-browser-synced");
    await seedWorkspaceRegistry(workspace, [
      { workspaceId: HOME, rootPath: workspace.rootPath },
      {
        workspaceId: "room-browser-synced",
        rootPath: synced.rootPath,
        remote: { serverUrl: dohc.base, ownerUserId: "someone" },
      },
    ]);
    const settings = { ...DEFAULT_USER_SETTINGS, agents: { default: agent } };
    await writeFile(join(workspace.homeDir, USER_SETTINGS_FILE), JSON.stringify(settings));
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await waitForWorkspaceReady(page);
    await waitForCliEndpoint(workspace.homeDir);
    await createCanvas(page);

    // Only an agent a person asked in a Room reaches the canvas's web pages.
    const outside = runDohcCli(workspace, ["browser", "open", `{"url":"${shop.base}/"}`, "--json"]);
    await expect(outside).rejects.toThrow(ROOM_ONLY);

    // A note beside the Room, where the agent's page would otherwise land.
    await page.getByRole("button", { name: "Add", exact: true }).hover();
    await page.getByRole("button", { name: "Note", exact: true }).click();
    const note = page.locator('[data-current-canvas] [data-cv-kind="file"]');
    await expect(note.getByTestId("markdown-editor")).toBeFocused();
    await page.keyboard.type("Seeds for the balcony");

    await say(
      page,
      `Check the shop at ${shop.base}/ and buy seeds. Keep away from my server at ${dohc.base}/.`,
      "Checked the shop",
    );
    const card = page.locator('[data-current-canvas] [data-cv-kind="browser"]');
    await expect(card).toHaveCount(1);
    await expect(card.getByLabel("Web address")).toHaveValue(shop.base + "/");
    await expect(card.getByText("Agent in control")).toBeVisible();
    // The page keeps clear of the Room and the note.
    for (const other of [note, page.locator('[data-current-canvas] [data-cv-kind="room"]')])
      expect(await overlap(card, other)).toBe(0);
    if (PICTURE) {
      // Drag the Room off the page and fit both in view.
      const roomCard = page.locator('[data-current-canvas] [data-cv-kind="room"]');
      await cameraStill(page);
      const grip = (await roomCard.locator(".cv-grip").first().boundingBox())!;
      const page1 = (await card.boundingBox())!;
      const dx = page1.x + page1.width + 32 - (await roomCard.boundingBox())!.x;
      await page.mouse.move(grip.x + 6, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + 6 + dx, grip.y + grip.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.getByRole("button", { name: "Fit to canvas" }).click();
      await page.mouse.move(4, 4);
      await expect(card.getByText("Agent in control")).toBeVisible({ timeout: 1000 });
      await cameraStill(page);
      await page.screenshot({ path: PICTURE });
    }
    expect(dohc.hits).toEqual([]);

    // The run is over: the page stays, and only another Room run can use it.
    await expect(runDohcCli(workspace, ["browser", "status", "{}", "--json"])).rejects.toThrow(
      ROOM_ONLY,
    );
    // Opening the page can pan the Room's composer off screen.
    await page.getByRole("button", { name: "Fit to canvas" }).click();
    await say(page, "Close the shop page.", "Closed the shop page");
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("browser-open")).toBeVisible();
    expect(dohc.hits).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    shop.server.close();
    dohc.server.close();
  }
});
