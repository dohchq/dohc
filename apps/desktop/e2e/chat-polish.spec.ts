import { activityPin } from "../src/testPins";
import { expect, test } from "@playwright/test";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
} from "./helpers/workspace";

test("emoji reactions and floating mentions stay visible without moving the composer", async ({}, testInfo) => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "reaction-polish");
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await page.getByTestId(activityPin("chats")).click();
    await page.getByTestId("chats-channel").click();
    await expect(page.getByTestId("chats-channel-empty")).toBeVisible();
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`posts-empty-${theme}.png`) });
    }
    expect(
      await page.getByTestId("chats-feed-column").evaluate((node) => ({
        overflowY: getComputedStyle(node).overflowY,
        overflow: node.scrollHeight - node.clientHeight,
      })),
    ).toEqual({ overflowY: "auto", overflow: 0 });
    await page.getByTestId("chats-new-thread-composer").fill("Polished reactions");
    await page.getByTestId("chats-new-thread-composer").press("Enter");
    const view = page.locator("main");
    const composer = view.getByTestId("chats-composer");
    // A has-locator is matched inside the form, so it can't start at main.
    const frame = view.locator("form", { has: page.getByTestId("chats-composer") });
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await composer.fill("@");
      const menu = view.getByTestId("chats-mention-menu");
      await expect(menu).toBeVisible();
      await waitForVisibleAnimations(page);
      const openBox = await composer.boundingBox();
      const menuBox = await menu.boundingBox();
      const frameBox = await frame.boundingBox();
      // 4px over the frame, the gap every floating menu keeps.
      expect(frameBox!.y - (menuBox!.y + menuBox!.height)).toBeCloseTo(4, 1);
      expect(Math.abs(menuBox!.x - frameBox!.x)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(`mentions-${theme}.png`) });
      await composer.press("Escape");
      const closedBox = await composer.boundingBox();
      expect(closedBox!.y).toBe(openBox!.y);
      await composer.fill("");
    }
    const trigger = view.getByTestId("chats-add-reaction").first();
    await view.locator('article[data-testid="chats-message"]').hover();
    await expect(trigger).toBeVisible();
    await trigger.click();
    await page.getByRole("textbox", { name: "Search emoji or paste any emoji" }).fill("🧑🏽‍🚀");
    const astronaut = page.getByRole("button", { name: "🧑🏽‍🚀", exact: true });
    await expect(astronaut).toBeVisible();
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`reactions-${theme}.png`) });
    }
    const astronautPill = view.locator('[data-testid="chats-reaction-pill"][data-emoji="🧑🏽‍🚀"]');
    await astronaut.click();
    await expect(astronautPill).toBeVisible();
    await view.locator('article[data-testid="chats-message"]').hover();
    await trigger.click();
    await page.getByRole("textbox", { name: "Search emoji or paste any emoji" }).fill("🧑🏽‍🚀");
    await astronaut.click();
    await expect(astronautPill).toHaveCount(0);
    // The menu opens above even when the composer has no room for it below.
    // A short thread leaves its composer high, so the window ends just
    // under the composer's frame, with less room than one row of the menu.
    await page.setViewportSize({ width: 1280, height: 480 });
    const placed = await frame.boundingBox();
    await page.setViewportSize({ width: 1280, height: Math.ceil(placed!.y + placed!.height + 30) });
    await composer.fill("@");
    const upperMenu = view.getByTestId("chats-mention-menu");
    await expect(upperMenu).toBeVisible();
    await waitForVisibleAnimations(page);
    const lowComposerBox = await composer.boundingBox();
    const lowFrameBox = await frame.boundingBox();
    const upperMenuBox = await upperMenu.boundingBox();
    expect(lowFrameBox!.y - (upperMenuBox!.y + upperMenuBox!.height)).toBeCloseTo(4, 1);
    await composer.press("Escape");
    expect((await composer.boundingBox())!.y).toBe(lowComposerBox!.y);
    await composer.fill("");
    await page.setViewportSize({ width: 1280, height: 800 });
    await view.getByTestId("chats-thread-back").click();
    await page.setViewportSize({ width: 1280, height: 480 });
    await view
      .getByTestId("chats-new-thread-composer")
      .fill("Where do we stay?\nTwo nights\nor three");
    await view.getByTestId("chats-new-thread-add").click();
    await page.getByTestId("chats-new-thread-poll-toggle").click();
    const choices = view.getByTestId("chats-new-thread-poll-choice");
    while ((await choices.count()) < 7) {
      await view.getByTestId("chats-new-thread-poll-add").click();
    }
    const pane = await view.getByTestId("chats-channel-view").evaluate((node) => node.clientHeight);
    const feed = await view.getByTestId("chats-feed-column").evaluate((node) => node.clientHeight);
    expect(feed).toBeGreaterThan(pane * 0.3);
    await view.getByTestId("chats-new-thread-send").scrollIntoViewIfNeeded();
    await expect(view.getByTestId("chats-new-thread-send")).toBeInViewport();
    await view.getByTestId("chats-new-thread-poll-remove").click();
    await view.getByTestId("chats-new-thread-composer").fill("");
    await page.setViewportSize({ width: 1280, height: 800 });
    const card = view.getByTestId("chats-post-card").first();
    await card.hover();
    await card.getByTestId("chats-post-like").click();
    await page.getByRole("textbox", { name: "Search emoji or paste any emoji" }).fill("otter");
    await page.getByRole("button", { name: "🦦", exact: true }).click();
    await expect(
      card.locator('[data-testid="chats-post-reaction-pill"][data-emoji="🦦"]'),
    ).toBeVisible();
    await page.getByTestId("chats-feed-link").click();
    const homeTrigger = view.getByTestId("chats-feed-like").first();
    const homeToolbar = view.getByTestId("chats-feed-message-toolbar").first();
    await page.mouse.move(0, 0);
    await expect(homeToolbar).toHaveCSS("opacity", "0");
    await view.getByTestId("chats-feed-item").first().hover();
    await expect(homeToolbar).toHaveCSS("opacity", "1");
    await expect(homeTrigger).toBeVisible();
    await homeTrigger.click();
    await page.getByRole("textbox", { name: "Search emoji or paste any emoji" }).fill("🦋");
    await page.getByRole("button", { name: "🦋", exact: true }).click();
    await expect(
      view.locator('[data-testid="chats-feed-reaction-pill"][data-emoji="🦋"]'),
    ).toBeVisible();
    for (const emoji of ["1️⃣", "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"]) {
      await view.getByTestId("chats-feed-item").first().hover();
      await homeTrigger.click();
      await page.getByRole("textbox", { name: "Search emoji or paste any emoji" }).fill(emoji);
      await page.getByRole("button", { name: emoji, exact: true }).click();
      await expect(
        view.getByTestId("chats-feed-reaction-pill").filter({ hasText: emoji }),
      ).toBeVisible();
    }
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      const homeCard = view.getByTestId("chats-feed-item").first();
      await page.mouse.move(0, 0);
      await expect(homeCard).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await waitForVisibleAnimations(page);
      const surface = await homeCard.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          background: style.backgroundColor,
          radius: style.borderRadius,
          padding: style.paddingLeft,
        };
      });
      await page.screenshot({ path: testInfo.outputPath(`home-card-${theme}.png`) });
      await homeCard.getByRole("button").first().click();
      const opened = view.locator('article[data-testid="chats-message"]');
      await expect(opened).toBeVisible();
      await expect(opened).toHaveCSS("background-color", surface.background);
      await expect(opened).toHaveCSS("border-radius", surface.radius);
      await expect(opened).toHaveCSS("padding-left", surface.padding);
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`opened-card-${theme}.png`) });
      await page.getByTestId("chats-feed-link").click();
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
