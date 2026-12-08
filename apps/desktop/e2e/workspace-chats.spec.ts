import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  desktopPins,
  settingsNavPin,
  editorTabTestId,
  editorTabPrefixPattern,
} from "../src/testPins";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { expect, test } from "@playwright/test";
import { waitForVisibleAnimations } from "./helpers/animations";
import { seedThroughDaemon } from "./helpers/daemonSeed";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openAboutPanel,
  openChatsView,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  waitForFileObjectId,
  writeWorkspaceFiles,
  openSettings,
  openSearchView,
  openExplorerView,
  sidebarChat,
} from "./helpers/workspace";

test("general channel, composer-first chats, relaunch persistence, unread, search", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "chats-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    let page = desktop.page;

    await openChatsView(page);
    await expect(page.getByTestId("chats-channel-name")).toHaveText("general");

    await page.getByTestId("chats-channel").click();
    await expect(page.getByTestId("chats-channel-view")).toBeVisible();
    await expect(page.getByTestId("chats-channel-view").locator("input")).toHaveCount(0);
    const newThreadComposer = page.getByTestId("chats-new-thread-composer");
    await newThreadComposer.fill("Let's plan the launch this week.");
    await newThreadComposer.press("Enter");

    await expect(page.getByTestId("chats-thread-view")).toBeVisible();
    await expect(page.getByTestId("chats-thread-title")).toHaveText(
      "Let's plan the launch this week.",
    );
    await expect(page.getByTestId("chats-message-body")).toContainText(
      "Let's plan the launch this week.",
    );
    await expect(page.getByTestId("chats-message-author")).toHaveText("You");

    const composer = page.getByTestId("chats-composer");
    await composer.fill("Second message here.");
    await composer.press("Enter");
    await expect(page.getByTestId("chats-message-body")).toHaveCount(2);

    await page.getByTestId("chats-thread-back").click();
    await expect(page.getByTestId("chats-post-title")).toHaveText(
      "Let's plan the launch this week.",
    );
    await expect(page.getByTestId("chats-thread-unread")).toHaveCount(0);
    await expect((await openChatsView(page)).getByTestId("chats-channel")).toHaveAttribute(
      "data-thread-count",
      "1",
    );
    await page
      .getByTestId(editorTabPrefixPattern("tab://chats/channel/", true))
      .getByRole("button", { name: "Close general" })
      .click();

    // Relaunch: channel chats are durable engine state. Between sessions an
    // agent starts a second chat through the engine daemon over RPC, the
    // external write path. It must arrive unread.
    //
    // What this pins is durability across a relaunch. The live case — an
    // external write reaching the running app — needs the CLI endpoint into
    // the app's own daemon, and is covered by "an agent chat written by the
    // CLI while the app runs arrives unread live" in
    // workspace-chats-feed.spec.ts.
    await desktop.close();
    await seedThroughDaemon({ workspaceId, rootPath: temp.rootPath }, async ({ chats }) => {
      const general = await chats.findChannelBySlug({
        workspaceId,
        slug: "general",
      });
      expect(general).not.toBeNull();
      if (!general) throw new Error("general channel missing");
      await chats.startChannelThread({
        authorActorKey: null,
        workspaceId,
        channelId: general.id,
        author: { kind: "agent", displayName: "Nova" },
        authorOwnerDisplayName: "Sam",
        body: "The zeppelin-cadence report is ready.",
      });
    });
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    page = desktop.page;
    // Tabs restore on relaunch, so Chats may come back open. openChatsView
    // shows it either way: what this test pins is chat-data durability.
    // Each conversation below opens in its own tab, which hides Chats.
    const panel = await openChatsView(page);
    const view = page.locator("main");
    await expect(panel.getByTestId("chats-channel-name")).toHaveText("general");
    await expect(panel.getByTestId("chats-channel")).toHaveAttribute("data-thread-count", "2");
    await panel.getByTestId("chats-channel").click();
    await view
      .getByTestId("chats-thread")
      .filter({ hasText: "Let's plan the launch this week." })
      .click();
    await expect(view.getByTestId("chats-message-body")).toHaveCount(2);

    await view.getByTestId("chats-thread-back").click();
    const agentThreadRow = view.getByTestId("chats-thread").filter({ hasText: "zeppelin-cadence" });
    await expect(agentThreadRow).toBeVisible();
    await expect(agentThreadRow.getByTestId("chats-thread-unread")).toHaveText("1");

    await openChatsView(page);
    await expect(panel.getByTestId("chats-channel-unread")).toHaveText("1 unread");
    await expect(panel.getByTestId("chats-channel-name")).toHaveClass(/font-semibold/);

    await panel.getByTestId("chats-channel").click();
    await agentThreadRow.click();
    await expect(view.getByTestId("chats-message-author")).toHaveText("Nova");
    await view.getByTestId("chats-thread-back").click();
    await expect(view.getByTestId("chats-thread-unread")).toHaveCount(0);
    await openChatsView(page);
    await expect(panel.getByTestId("chats-channel-name")).toBeVisible();
    await expect(panel.getByTestId("chats-channel-unread")).toHaveCount(0);

    await openSearchView(page);
    await page.getByTestId("search-input").fill("zeppelin-cadence");
    const chatGroup = page
      .locator('[data-testid="search-result-group"]')
      .filter({ hasText: "The zeppelin-cadence report is ready." });
    await expect(chatGroup).toBeVisible({ timeout: 20_000 });
    await expect(chatGroup.getByTestId("search-group-toggle")).toContainText(", chat");
    await expect(chatGroup.getByTestId("search-result-row").first()).toBeVisible();
    for (const preview of await chatGroup.getByTestId("search-result-row").allTextContents()) {
      expect(preview).not.toMatch(/^#/);
    }

    await page.getByTestId("search-input").fill("Nova");
    await expect(
      page.getByTestId("search-result-row").filter({ hasText: /^Nova \(agent\)$/ }),
    ).toBeVisible({ timeout: 20_000 });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a sidebar Chats click opens the conversation in its own tab and the sidebar keeps its list", async ({}, testInfo) => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await seedWorkspaceManifest(temp, "chats-expand-e2e");
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "# Notes\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    let page = desktop.page;

    // A document tab first, so tab switching can be exercised later.
    await explorerRow(page, "notes.md").click();
    await expect(page.getByTestId(editorTabTestId("notes.md"))).toBeVisible();

    // Switch Settings -> Open chats in to Side pane to verify the side-pane flow beside work.
    const settingsDialog = await openSettings(page);
    await settingsDialog.getByTestId("settings-search").fill("Open chats in");
    const openInRow = settingsDialog.getByTestId("settings-row-chats-open-in");
    await expect(openInRow.getByRole("radio", { name: "Tab", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await openInRow.getByRole("radio", { name: "Side pane", exact: true }).click();
    await expect(openInRow.getByRole("radio", { name: "Side pane", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(settingsDialog.getByText("Saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close settings" }).click();

    const general = await sidebarChat(page, "general");
    await general.click();
    const aboutRail = page.getByTestId("about-rail");
    await expect(aboutRail).toBeVisible();
    await expect(aboutRail.getByTestId("chats-channel-view")).toBeVisible();
    await expect(page.getByTestId(editorTabTestId("notes.md"))).toHaveAttribute(
      "data-active",
      "true",
    );
    await expect(general).toHaveAttribute("aria-current", "page");
    await aboutRail.getByRole("button", { name: "Close conversation" }).click();

    // Switch Settings -> Open chats in back to Tab (default) to exercise the full-tab flow.
    await openSettings(page);
    await settingsDialog.getByTestId("settings-search").fill("Open chats in");
    await openInRow.getByRole("radio", { name: "Tab", exact: true }).click();
    await expect(openInRow.getByRole("radio", { name: "Tab", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(settingsDialog.getByText("Saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close settings" }).click();

    // With Open chats in = Tab, clicking the sidebar row opens a full editor tab.
    await general.click();
    const chatsTab = page.getByTestId(editorTabPrefixPattern("tab://chats/channel/", true));
    await expect(chatsTab).toBeVisible();
    await expect(chatsTab).toHaveAttribute("data-active", "true");
    const pageChannelView = page.locator('[data-testid="chats-channel-view"][data-variant="page"]');
    await expect(pageChannelView).toBeVisible();
    await expect(chatsTab).toContainText("general");
    await expect(pageChannelView.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
    await pageChannelView.getByTestId("chats-new-thread-composer").focus();
    await page.keyboard.press("Escape");
    await expect(pageChannelView).toBeVisible();
    await expect(page.locator('main [data-testid="chats-view"]')).toHaveCount(0);
    await expect(general).toBeVisible();
    await expect(general).toHaveAttribute("aria-current", "page");

    const newThreadComposer = pageChannelView.getByTestId("chats-new-thread-composer");
    await newThreadComposer.fill("Expand me into a tab.");
    await newThreadComposer.press("Enter");
    const pageThreadView = page.locator('[data-testid="chats-thread-view"][data-variant="page"]');
    await expect(pageThreadView).toBeVisible();
    await expect(pageThreadView.getByTestId("chats-thread-post-title")).toHaveText(
      "Expand me into a tab.",
    );
    const back = pageThreadView.getByRole("button", { name: "Back to #general", exact: true });
    const column = pageThreadView.getByTestId("chats-thread-column");
    const composerBox = await pageThreadView.getByTestId("chats-composer").boundingBox();
    const columnBox = await column.boundingBox();
    const viewBox = await pageThreadView.boundingBox();
    expect(composerBox).not.toBeNull();
    expect(columnBox).not.toBeNull();
    expect(viewBox).not.toBeNull();
    expect(composerBox!.y).toBeGreaterThanOrEqual(columnBox!.y + columnBox!.height);
    const composerFloor = viewBox!.y + viewBox!.height - (composerBox!.y + composerBox!.height);
    expect(composerFloor).toBeGreaterThanOrEqual(0);
    expect(composerFloor).toBeLessThan(100);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      await back.focus();
      await expect(back).toBeFocused();
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`post-navigation-${theme}.png`) });
    }
    await expect(page.getByTestId("chats-composer")).toHaveCount(1);
    await page.getByTestId("chats-composer").fill("draft in flight");

    await page.getByTestId(editorTabTestId("notes.md")).click();
    await expect(general).toBeVisible();
    await expect(general).not.toHaveAttribute("aria-current", "page");
    await chatsTab.click();
    await expect(pageThreadView).toBeVisible();
    await expect(pageThreadView.getByTestId("chats-composer")).toHaveValue("draft in flight");

    await openChatsView(page);
    const homeTab = page.getByTestId(editorTabTestId("tab://chats"));
    await expect(homeTab).toContainText("Chats");
    await expect(chatsTab).toContainText("Expand me into a tab.");
    await expect(page.getByTestId("chats-personal-feed")).toBeVisible();
    await expect(page.getByTestId("chats-feed-back")).toHaveCount(0);
    await general.click();
    await expect(pageThreadView).toBeVisible();
    await expect(pageThreadView.getByTestId("chats-composer")).toHaveValue("draft in flight");
    await expect(chatsTab).toHaveCount(1);
    await pageThreadView.getByTestId("chats-thread-back").click();
    await expect(pageChannelView).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const allChats = page
      .getByRole("region", { name: "Chats", exact: true })
      .getByTestId("chats-open-tab");
    for (const theme of ["Light", "Dark"] as const) {
      await openSettings(page);
      await page.getByTestId(settingsNavPin("appearance")).click();
      await page.getByRole("radio", { name: theme, exact: true }).click();
      await page.getByRole("button", { name: "Close settings" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());
      await allChats.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("chats-personal-feed")).toBeVisible();
      await waitForVisibleAnimations(page);
      await page.screenshot({
        path: test.info().outputPath(`chat-home-${theme.toLowerCase()}.png`),
      });
      await general.focus();
      await page.keyboard.press("Enter");
      await expect(pageChannelView).toBeVisible();
      await waitForVisibleAnimations(page);
      await page.screenshot({
        path: test.info().outputPath(`chat-channel-${theme.toLowerCase()}.png`),
      });
    }
    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp });
    page = desktop.page;
    await expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true");
    await expect(
      page.getByTestId(editorTabPrefixPattern("tab://chats/channel/", true)),
    ).toContainText("general");
    await expect(page.getByTestId(editorTabTestId("tab://chats"))).toContainText("Chats");
    await page.getByTestId(editorTabTestId("tab://chats")).click();
    await expect(page.getByTestId("chats-personal-feed")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("switching back to a chat tab shows what it showed, without loading lines", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    const workspaceId = "chats-switch-e2e";
    await seedWorkspaceManifest(temp, workspaceId);
    await seedThroughDaemon({ workspaceId, rootPath: temp.rootPath }, async ({ chats }) => {
      await chats.ensureGeneralChannel({ workspaceId });
      await chats.createChannel({
        workspaceId,
        name: "Trip plan",
        type: "chat",
      });
    });
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "# Notes\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    await explorerRow(page, "notes.md").click();
    const notesTab = page.getByTestId(editorTabTestId("notes.md"));
    await expect(notesTab).toBeVisible();

    const panel = await openChatsView(page);
    await panel.getByTestId("chats-channel").filter({ hasText: "Trip plan" }).click();
    const channelView = page.locator('[data-testid="chats-channel-view"][data-variant="page"]');
    await expect(channelView.getByTestId("chats-channel-title")).toHaveText("Trip plan");
    await channelView.getByTestId("chats-lane-composer").fill("Lane hello");
    await channelView.getByTestId("chats-lane-composer").press("Enter");
    await expect(channelView.getByTestId("chats-lane-message-body")).toHaveText("Lane hello");
    const tripTab = page
      .getByTestId(editorTabPrefixPattern("tab://chats/channel/", true))
      .filter({ hasText: "Trip plan" });

    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "general" })
      .click();
    await expect(channelView.getByTestId("chats-channel-title")).toHaveText("general");
    await channelView.getByTestId("chats-new-thread-composer").fill("Launch post");
    await channelView.getByTestId("chats-new-thread-composer").press("Enter");
    const threadView = page.locator('[data-testid="chats-thread-view"][data-variant="page"]');
    await threadView.getByTestId("chats-composer").fill("Reply one");
    await threadView.getByTestId("chats-composer").press("Enter");
    await expect(threadView.getByTestId("chats-message-body")).toHaveCount(2);
    const generalTab = page
      .getByTestId(editorTabPrefixPattern("tab://chats/channel/", true))
      .filter({ hasText: "Launch post" });

    // Counts loading lines put on the page from now on, shown yet or not.
    const watchForLoadingLines = () =>
      page.evaluate(() => {
        const state = window as unknown as {
          loadingLines: number;
          loadingWatch?: MutationObserver;
        };
        state.loadingWatch?.disconnect();
        state.loadingLines = 0;
        state.loadingWatch = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (
                node instanceof Element &&
                (node.matches("[data-pending-state]") || node.querySelector("[data-pending-state]"))
              ) {
                state.loadingLines += 1;
              }
            }
          }
        });
        state.loadingWatch.observe(document.body, { childList: true, subtree: true });
      });
    const loadingLines = () =>
      page.evaluate(() => (window as unknown as { loadingLines: number }).loadingLines);

    // An agent-style chat Group: its messages.
    await watchForLoadingLines();
    await tripTab.click();
    await expect(channelView.getByTestId("chats-lane-message-body")).toHaveText("Lane hello");
    expect(await loadingLines()).toBe(0);

    // A post: its messages.
    await watchForLoadingLines();
    await generalTab.click();
    await expect(threadView.getByTestId("chats-message-body")).toHaveCount(2);
    expect(await loadingLines()).toBe(0);

    // A Group's posts.
    await threadView.getByTestId("chats-thread-back").click();
    await expect(channelView.getByTestId("chats-post-title")).toHaveText("Launch post");
    await notesTab.click();
    await expect(channelView).toHaveCount(0);
    await watchForLoadingLines();
    await page
      .getByTestId(editorTabPrefixPattern("tab://chats/channel/", true))
      .filter({ hasText: "general" })
      .click();
    await expect(channelView.getByTestId("chats-post-title")).toHaveText("Launch post");
    expect(await loadingLines()).toBe(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("About for a Group lists the files its messages mention and opens one", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "chats-about-links-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await writeWorkspaceFiles(temp, [
      { path: "data/funnel.csv", contents: "step,share\nsigned up,27\n" },
      { path: "notes/plan.md", contents: "# Plan\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    for (const path of ["data/funnel.csv", "notes/plan.md"])
      await waitForFileObjectId(page, workspaceId, path);

    const panel = await openChatsView(page);
    await panel.getByTestId("chats-channel").click();
    const channelView = page.locator('[data-testid="chats-channel-view"][data-variant="page"]');
    const opening = channelView.getByTestId("chats-new-thread-composer");
    await opening.fill(
      "Numbers are in @[data/funnel.csv] and the plan is @[notes/plan.md] for review",
    );
    await opening.press("Enter");
    const threadView = page.locator('[data-testid="chats-thread-view"][data-variant="page"]');
    await expect(threadView).toBeVisible();
    const reply = threadView.getByTestId("chats-composer");
    await reply.fill("@[data/funnel.csv] changed again");
    await reply.press("Enter");
    await expect(threadView.getByTestId("chats-message-body")).toHaveCount(2);

    await openAboutPanel(page);
    const about = page.getByTestId(desktopPins.aboutRail);
    await expect(about.getByTestId("about-panel")).toHaveAttribute(
      "data-conversation-kind",
      "group",
    );
    const links = about.getByTestId("about-conversation-link");
    // The conversation's link index may still be building when About opens.
    await expect(links).toHaveCount(2, { timeout: 30_000 });
    await expect(about.getByTestId("about-conversation-links-gathering")).toHaveCount(0);
    expect(
      await links.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-path"))),
    ).toEqual(["data/funnel.csv", "notes/plan.md"]);
    await expect(links.first().getByTestId("about-conversation-link-authors")).toContainText(
      "Mentioned by",
    );

    await links.nth(1).click();
    await expect(page.getByTestId(editorTabTestId("notes/plan.md"))).toHaveAttribute(
      "data-active",
      "true",
    );
    await expect(about.getByTestId("about-header")).toHaveText("plan");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Group Posts | Chat sits beside the Group title, Post Back names the Group, and agent links open straight in Chat", async ({}, testInfo) => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "chats-nav-clarity-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await writeFile(
      join(temp.homeDir, USER_SETTINGS_FILE),
      `${JSON.stringify(
        {
          ...DEFAULT_USER_SETTINGS,
          agents: {
            default: {
              name: "Nova",
              hue: "olive",
              launch: { command: "echo ok" },
              changesFiles: true,
              enabled: false,
              timeoutMinutes: 1,
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "# Launch plan\n" }]);
    await seedThroughDaemon({ workspaceId, rootPath: temp.rootPath }, async ({ chats }) => {
      await chats.ensureGeneralChannel({ workspaceId });
      const planning = await chats.createChannel({
        workspaceId,
        name: "planning",
        type: "both",
      });
      await chats.startChannelThread({
        authorActorKey: null,
        workspaceId,
        channelId: planning.id,
        author: { kind: "human", displayName: "You" },
        body: "Kickoff notes for Q3 launch.",
      });
      const agent = await chats.ensureAgentChannel({
        workspaceId,
        agentId: "default",
        name: "Nova",
      });
      await chats.startChannelThread({
        authorActorKey: null,
        workspaceId,
        channelId: agent.id,
        author: { kind: "agent", displayName: "Nova" },
        body: "Reviewed @[plan.md] and left two notes.",
      });
    });

    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    await waitForFileObjectId(page, workspaceId, "plan.md");

    const panel = await openChatsView(page);
    await panel.getByTestId("chats-channel").filter({ hasText: "planning" }).click();
    const channelView = page.locator('[data-testid="chats-channel-view"][data-variant="page"]');
    await expect(channelView).toBeVisible();
    await expect(channelView.getByTestId("chats-channel-title")).toHaveText("planning");
    await expect(channelView.getByTestId("chats-group-lane-posts")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await channelView.getByTestId("chats-group-lane-posts").evaluate((el) => el.closest("h2")),
    ).toBeNull();

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`group-lanes-${theme}.png`) });
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

    await channelView.getByTestId("chats-post-card").first().click();
    const threadView = page.locator('[data-testid="chats-thread-view"][data-variant="page"]');
    await expect(threadView).toBeVisible();
    const back = threadView.getByRole("button", { name: "Back to #planning", exact: true });
    await expect(back).toContainText("#planning");
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`post-breadcrumb-${theme}.png`) });
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await back.click();
    await expect(channelView).toBeVisible();
    await expect(channelView.getByTestId("chats-group-lane-posts")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await (
      await openChatsView(page)
    )
      .getByTestId("chats-my-agent")
      .filter({ hasText: "Nova" })
      .click();
    await expect(channelView.getByTestId("chats-channel-title")).toHaveText("Nova");
    const laneComposer = channelView.getByTestId("chats-lane-composer");
    await laneComposer.fill("Check @[plan.md] before Friday.");
    await laneComposer.press("Enter");
    await expect(channelView.getByTestId("chats-lane-message-body").last()).toContainText(
      "before Friday",
    );
    await page.getByRole("tab", { name: /Nova/ }).getByRole("button", { name: /Close/ }).click();

    await openExplorerView(page);
    await explorerRow(page, "plan.md").click();
    await openAboutPanel(page);
    const about = page.getByTestId(desktopPins.aboutRail);
    const linksToggle = about.getByRole("button", { name: /Links/ });
    await expect(linksToggle).toContainText("1", { timeout: 30_000 });
    if ((await linksToggle.getAttribute("aria-expanded")) === "false") await linksToggle.click();
    const mention = about.getByTestId("chat-file-mention").first();
    await expect(mention).toBeVisible();
    await mention.click();
    await expect(channelView).toBeVisible();
    await expect(channelView.getByTestId("chats-channel-title")).toHaveText("Nova");
    await expect(page.getByTestId("chats-thread-view")).toHaveCount(0);
    await expect(channelView.getByTestId("chats-lane-composer")).toBeVisible();
    await expect(channelView.getByTestId("chats-lane-message-body").last()).toContainText(
      "before Friday",
    );

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: testInfo.outputPath(`agent-dm-from-mention-${theme}.png`) });
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("performance: channel-list first paint and composer send latency", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "chats-perf-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    // 50 channels x 10 threads = 500 threads (each with one message), seeded
    // through the engine daemon over RPC.
    await seedThroughDaemon({ workspaceId, rootPath: temp.rootPath }, async ({ chats }) => {
      await chats.ensureGeneralChannel({ workspaceId });
      for (let channelIndex = 1; channelIndex < 50; channelIndex += 1) {
        const channel = await chats.createChannel({
          workspaceId,
          name: `channel-${String(channelIndex).padStart(2, "0")}`,
        });
        for (let threadIndex = 0; threadIndex < 10; threadIndex += 1) {
          await chats.startChannelThread({
            authorActorKey: null,
            workspaceId,
            channelId: channel.id,
            author: { kind: "human", displayName: "You" },
            body: `Seed thread ${threadIndex} in ${channel.name}: budget check.`,
          });
        }
      }
      const general = await chats.findChannelBySlug({
        workspaceId,
        slug: "general",
      });
      if (!general) throw new Error("general channel missing");
      for (let threadIndex = 0; threadIndex < 10; threadIndex += 1) {
        await chats.startChannelThread({
          authorActorKey: null,
          workspaceId,
          channelId: general.id,
          author: { kind: "human", displayName: "You" },
          body: `Seed thread ${threadIndex} in general: budget check.`,
        });
      }
    });

    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;

    // Channel-list first paint: click-to-50-painted-rows measured inside the
    // page (rAF-polled), so harness polling/CDP overhead does not count
    // against the budget. Includes the lazy view chunk + the IPC round trip.
    // The sidebar's Chats All opens the Chats tab and its directory.
    await expect(page.getByRole("region", { name: "Chats", exact: true })).toBeVisible();
    const firstPaintMs = await page.evaluate(async () => {
      const all = [
        ...document.querySelectorAll<HTMLButtonElement>('section[aria-label="Chats"] button'),
      ].find((button) => button.textContent?.trim() === "All");
      if (!all) throw new Error("the sidebar's Chats All is missing");
      const start = performance.now();
      all.click();
      await new Promise<void>((resolve) => {
        const check = () => {
          const rows = document.querySelectorAll('[data-testid="chats-channel"]');
          if (rows.length >= 50) return resolve();
          requestAnimationFrame(check);
        };
        check();
      });
      return performance.now() - start;
    });
    await expect(page.getByTestId("chats-channel")).toHaveCount(50);
    console.log(
      `[perf] chats channel list first paint: ${firstPaintMs.toFixed(1)}ms (50 channels / 500 threads)`,
    );
    expect(firstPaintMs).toBeLessThan(500);

    await page.getByTestId("chats-channel").first().click();
    await page.getByTestId("chats-thread").first().click();
    await expect(page.getByTestId("chats-message-body").first()).toBeVisible();

    const samples: number[] = [];
    for (let sendIndex = 0; sendIndex < 11; sendIndex += 1) {
      const body = `perf probe message ${sendIndex}`;
      const elapsed = await page.evaluate(async (text) => {
        const composer = document.querySelector<HTMLTextAreaElement>(
          '[data-testid="chats-composer"]',
        );
        if (!composer) throw new Error("composer missing");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(composer, text);
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const form = composer.closest("form");
        if (!form) throw new Error("composer form missing");
        const start = performance.now();
        form.requestSubmit();
        await new Promise<void>((resolve) => {
          const check = () => {
            const bodies = document.querySelectorAll('[data-testid="chats-message-body"]');
            for (const node of bodies) {
              if (node.textContent === text) return resolve();
            }
            requestAnimationFrame(check);
          };
          check();
        });
        return performance.now() - start;
      }, body);
      samples.push(elapsed);
    }
    // Drop the first send (cold path) and take the median of the rest.
    const steady = samples.slice(1).sort((a, b) => a - b);
    const p50 = steady[Math.floor(steady.length / 2)];
    console.log(
      `[perf] composer send-to-rendered: p50 ${p50.toFixed(1)}ms (samples: ${samples
        .map((sample) => sample.toFixed(1))
        .join(", ")})`,
    );
    expect(p50).toBeLessThan(100);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
