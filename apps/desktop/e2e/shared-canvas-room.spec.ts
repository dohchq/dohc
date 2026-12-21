import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const OWNER = "e2e-room-owner";
const RECIPIENT = "e2e-room-recipient";
const WS = "shared-room-owner";

// Two desktops over one relay. The owner shares a canvas at Comment, and its
// Room comes with it: the recipient reads what was said before, posts, and
// reads the owner's reply. At View the Room stays readable and takes no post.
test("@canvas-cutover-shares a received canvas's Room is read at View and posted to at Comment and Edit", async () => {
  test.setTimeout(300_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: WS });
    await seedWorkspaceManifest(ownerTemp, WS);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    for (const [temp, user] of [
      [ownerTemp, OWNER],
      [recipientTemp, RECIPIENT],
    ] as const)
      await seedCloudCredentials(temp, {
        serverUrl: relay.baseUrl,
        relayUrl: relay.baseUrl,
        email: `${user}@dohc.test`,
        userId: user,
        token: `test:${user}`,
      });

    owner = await launchDesktopApp({ workspace: ownerTemp });
    const desk = owner.page;
    await openWorkspaceFromFirstRun(desk, ownerTemp);
    const title = await createCanvas(desk);
    const folder = `canvas-${await desk.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    const ownerRoom = desk.locator("[data-current-canvas] [data-canvas-room]");
    await ownerRoom.getByTestId("chats-lane-composer").fill("Kickoff: bring the float.");
    await ownerRoom.getByTestId("chats-lane-composer").press("Enter");
    await expect(ownerRoom).toContainText("Kickoff: bring the float.");

    // A second canvas brings the tab strip, where the first one's Share sheet opens.
    await createCanvas(desk);
    const tabs = desk.getByRole("navigation", { name: "Open canvases" });
    const shareTab = tabs.getByRole("button", { name: title, exact: true });
    await shareTab.click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    const sheet = desk.getByTestId("share-dialog");
    await sheet.getByTestId("share-email").fill(`${RECIPIENT}@dohc.test`);
    await sheet.getByTestId("share-access").click();
    await desk.getByTestId("share-access-comment").click();
    await sheet.getByTestId("share-create").click();
    await expect(sheet.getByTestId("share-invited")).toContainText(`${RECIPIENT}@dohc.test`, {
      timeout: 30_000,
    });
    const level = sheet.locator('[data-testid^="share-person-access-"]').first();
    await expect(level).toContainText("Can comment");
    const shared = await desk.evaluate(async (path) => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const row = (await api.listRelayShares()).granted.find(
        (entry) =>
          entry.revokedAtMs === null &&
          JSON.stringify(entry.selector) === JSON.stringify({ paths: [path], versionId: null }),
      )!;
      const details = await api.getShareCopyDetails({
        shareId: row.shareId,
        grantId: row.grantId,
      });
      return {
        shareId: row.shareId,
        grantId: row.grantId,
        shareCode: details.status === "active" ? details.shareCode : "",
      };
    }, folder);
    const setLevel = async (access: "view" | "edit", words: string) => {
      await level.click();
      await desk.getByTestId(`share-person-access-${shared.grantId}-${access}`).click();
      await expect(level).toContainText(words, { timeout: 30_000 });
    };

    // From an empty home: the Room shows what was said before, and takes a post.
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    let page = recipient.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(shared.shareCode);
    await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("open-share-start").click();
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    const room = (on: Page) => canvasWidget(on, "Room");
    await expect(room(page)).toContainText("Kickoff: bring the float.", { timeout: 60_000 });
    // The owner has no profile name, so their post was written as "You". Here it's theirs.
    const kickoffAuthor = room(page).getByTestId("chats-lane-message-author").first();
    await expect(kickoffAuthor).toBeVisible();
    await expect(kickoffAuthor).not.toHaveText(/^You$/);
    await room(page).getByTestId("chats-lane-composer").fill("Two more boxes are coming.");
    await room(page).getByTestId("chats-lane-composer").press("Enter");
    await expect(room(page)).toContainText("Two more boxes are coming.");
    // Once it's sent, it no longer says it's waiting.
    await expect(room(page).getByTestId("shared-room-post-waiting")).toHaveCount(0, {
      timeout: 30_000,
    });
    await shoot(page, "shared-room-comment-empty-home");

    // The owner sees the post in their own Room and replies.
    await sheet.getByRole("button", { name: "Close" }).click();
    await shareTab.click();
    await expect(ownerRoom).toContainText("Two more boxes are coming.", { timeout: 60_000 });
    await ownerRoom.getByTestId("chats-lane-composer").fill("Thanks, I'll make room.");
    await ownerRoom.getByTestId("chats-lane-composer").press("Enter");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).textContent();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toContain("Thanks, I'll make room.");

    // At Edit, the received canvas reopens with its Room after a restart.
    await shareTab.click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    await setLevel("edit", "Can edit");
    await recipient.close();
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    page = recipient.page;
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    await expect(room(page)).toContainText("Thanks, I'll make room.", { timeout: 60_000 });
    await expect(room(page).getByTestId("chats-lane-composer")).toBeVisible();
    // A post at Edit reaches the owner's Room too.
    await room(page).getByTestId("chats-lane-composer").fill("The till is set up.");
    await room(page).getByTestId("chats-lane-composer").press("Enter");
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(ownerRoom).toContainText("The till is set up.", { timeout: 60_000 });
    await expect(room(page).getByTestId("shared-room-post-waiting")).toHaveCount(0, {
      timeout: 30_000,
    });
    await shoot(page, "shared-room-edit-existing");

    // A post whose send can't check the Room waits for Try again. A Refresh never sends it.
    await recipient.app.evaluate((_electron, canvasShareId) => {
      const real = globalThis.fetch;
      let roomChecks = 0;
      Object.assign(globalThis, { restoreRoomFetch: () => (globalThis.fetch = real) });
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const share = /^\/sync\/shares\/([^/]+)$/.exec(url.pathname)?.[1];
        // The post's two checks pass. The send's own check can't reach the relay.
        if (share && share !== canvasShareId && ++roomChecks > 2)
          throw new TypeError("fetch failed");
        return await real(input, init);
      }) as typeof fetch;
    }, shared.shareId);
    await room(page).getByTestId("chats-lane-composer").fill("The banner is up.");
    await room(page).getByTestId("chats-lane-composer").press("Enter");
    const notSent = room(page).getByTestId("shared-room-post-not-sent");
    await expect(notSent).toBeVisible({ timeout: 30_000 });
    await shoot(page, "shared-room-not-sent");
    await recipient.app.evaluate(() =>
      (globalThis as unknown as { restoreRoomFetch(): void }).restoreRoomFetch(),
    );
    const refresh = page.getByRole("button", { name: "Refresh" });
    await refresh.click();
    await expect(refresh).toBeEnabled({ timeout: 30_000 });
    await expect(room(page).getByTestId("chats-lane-composer")).toBeVisible();
    await expect(notSent).toBeVisible();
    await notSent.getByRole("button", { name: "Try again" }).click();
    await expect(notSent).toHaveCount(0, { timeout: 30_000 });
    await expect(ownerRoom).toContainText("The banner is up.", { timeout: 60_000 });

    // At View the Room stays readable and takes no post.
    await shareTab.click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    await setLevel("view", "Can view");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).getByTestId("chats-lane-read-only").count();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(1);
    await expect(room(page)).toContainText("Posting needs Comment or Edit on the canvas.");
    await expect(room(page)).toContainText("Two more boxes are coming.");
    await expect(room(page).getByTestId("chats-lane-composer")).toHaveCount(0);
    await shoot(page, "shared-room-view-existing");
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});

async function shoot(page: Page, name: string) {
  const dir = process.env.UI_AUDIT_SHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  const room = canvasWidget(page, "Room");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
    await room.screenshot({ path: join(dir, `${name}-panel-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
}
