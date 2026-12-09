import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { waitForVisibleAnimations } from "./helpers/animations";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  trustOpenWorkspace,
  openChatsView,
} from "./helpers/workspace";

const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOT_DIR === "") return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(async (value) => {
      document.documentElement.setAttribute("data-theme", value);
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, theme);
    await waitForVisibleAnimations(page);
    await page.screenshot({ path: join(SHOT_DIR, `work-links-${name}-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
}

test("an agent links a Group, a thread, and a file in a message, and each chip opens what it names", async () => {
  test.setTimeout(180_000);
  if (SHOT_DIR !== "") await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "work-links");
    await mkdir(join(temp.rootPath, "plans"), { recursive: true });
    await writeFile(join(temp.rootPath, "plans", "trip.md"), "# Trip\n\nFlights on Friday.\n");
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const main = page.locator("main");
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await waitForCliEndpoint(temp.homeDir);

    const cli = async (...args: string[]) =>
      JSON.parse((await runDohcCli(temp, [...args, "--as-agent", "--json"])).stdout);
    await cli("chat", "create-group", "Trip", "--type", "posts");
    await cli("chat", "create-group", "Notes", "--type", "posts");
    const flights = await cli(
      "chat",
      "post",
      "Trip",
      "--agent",
      "Nova",
      "--title",
      "Flights",
      "Book",
      "by",
      "Friday",
    );
    const group = await cli("chat", "link", "--group", "Trip");
    const threadLink = await cli("chat", "link", "--thread", flights.threadId);
    const file = await cli("chat", "link", "--path", "plans/trip.md");
    expect([group.kind, threadLink.kind, file.kind]).toEqual(["chat", "thread", "file"]);
    expect(group.link).toMatch(/^@\[work:[A-Za-z0-9_-]{43}\]$/u);
    await cli(
      "chat",
      "post",
      "Notes",
      "--agent",
      "Nova",
      `Plans live in ${group.link}. See ${threadLink.link} and ${file.link}.`,
    );

    await openChatsView(page);
    const card = main.getByTestId("chats-post-card").filter({ hasText: "Plans live in" });
    const thread = main.getByTestId("chats-thread-view");
    // Notes shows its feed, or the thread its tab last had open; Back
    // leaves another thread for the feed.
    const openPost = async () => {
      await (
        await openChatsView(page)
      )
        .getByTestId("chats-channel")
        .filter({ hasText: "Notes" })
        .click();
      await expect(async () => {
        if (await card.isVisible()) await card.getByTestId("chats-post-open").press("Enter");
        else if (!(await thread.textContent())?.includes("Plans live in"))
          await main.getByRole("button", { name: "Back" }).click();
        await expect(thread).toContainText("Plans live in", { timeout: 1_000 });
      }).toPass();
    };

    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "Notes" })
      .click();
    const chips = card.getByTestId("chats-post-title-work-link");
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(0)).toContainText("Trip");
    await expect(chips.nth(1)).toContainText("Flights");
    await expect(chips.nth(2)).toContainText("trip");
    const cardTripChip = card.getByRole("button", { name: "Open Trip", exact: true });
    await expect(cardTripChip).toBeVisible();
    await shoot(page, "a-post");
    await cardTripChip.click();
    await expect(main.getByTestId("chats-channel-title")).toHaveText("Trip");
    await expect(thread).toBeHidden();

    await openPost();
    await expect(thread.getByRole("button", { name: "Open Flights", exact: true })).toBeVisible();
    await expect(thread.getByRole("button", { name: "Open trip.md", exact: true })).toBeVisible();
    const titleChip = main.getByTestId("chats-thread-title-work-link");
    await expect(titleChip).toHaveCount(1);
    await expect(main.getByTestId("chats-thread-title")).not.toContainText("@[work:");
    await shoot(page, "b-thread-chips");
    await titleChip.click();
    await expect(main.getByTestId("chats-channel-title")).toHaveText("Trip");
    await shoot(page, "c-group");

    await openPost();
    await thread.getByRole("button", { name: "Open Flights", exact: true }).click();
    await expect(thread).toContainText("Book by Friday");
    await shoot(page, "d-thread");

    await openPost();
    await thread.getByRole("button", { name: "Open trip.md", exact: true }).click();
    await expect(page.getByText("Flights on Friday.")).toBeVisible();
    await shoot(page, "e-file");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent links an app and a data Collection by their folders, and each chip opens it", async () => {
  test.setTimeout(180_000);
  if (SHOT_DIR !== "") await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const sentinel = "Log your next workout.";
  try {
    await mkdir(join(temp.rootPath, "Workouts"), { recursive: true });
    await writeFile(
      join(temp.rootPath, "Workouts", "index.html"),
      `<!doctype html><title>Workouts</title><main>${sentinel}</main>`,
    );
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const main = page.locator("main");
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await waitForCliEndpoint(temp.homeDir);

    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Workout log");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const listed = await page.evaluate(
      async (id) => window.dohcDesktop!.dataset({ workspaceId: id, action: "list" }),
      workspaceId,
    );
    if (listed.kind !== "list" || !listed.datasets[0]?.datasetPath)
      throw Error("Expected the new Collection.");
    const folder = listed.datasets[0].datasetPath.replace(/\/?dataset\.json$/u, "");

    const cli = async (...args: string[]) =>
      JSON.parse((await runDohcCli(temp, [...args, "--as-agent", "--json"])).stdout);
    await cli("chat", "create-group", "Notes", "--type", "posts");
    const app = await cli("chat", "link", "--path", "Workouts");
    const data = await cli("chat", "link", "--path", folder);
    expect([app.kind, data.kind]).toEqual(["app", "collection"]);
    await cli(
      "chat",
      "post",
      "Notes",
      "--agent",
      "Nova",
      `The tracker is ${app.link}. Your sets are in ${data.link}.`,
    );

    await openChatsView(page);
    await page.getByTestId("chats-channel").filter({ hasText: "Notes" }).click();
    const card = main.getByTestId("chats-post-card").filter({ hasText: "The tracker is" });
    const chips = card.getByTestId("chats-post-title-work-link");
    await expect(chips).toHaveCount(2);
    await expect(chips.nth(0)).toContainText("Workouts");
    await expect(chips.nth(1)).toContainText("Workout log");
    await shoot(page, "f-app-and-collection");

    const thread = main.getByTestId("chats-thread-view");
    const openPost = async () => {
      await (
        await openChatsView(page)
      )
        .getByTestId("chats-channel")
        .filter({ hasText: "Notes" })
        .click();
      await expect(async () => {
        if (await card.isVisible()) await card.getByTestId("chats-post-open").press("Enter");
        else if (!(await thread.textContent())?.includes("The tracker is"))
          await main.getByRole("button", { name: "Back" }).click();
        await expect(thread).toContainText("The tracker is", { timeout: 1_000 });
      }).toPass();
    };
    await openPost();
    await thread
      .getByTestId("chats-message-body")
      .getByRole("button", { name: "Open Workouts", exact: true })
      .click();
    await expect(
      page.frameLocator('[data-testid="site-preview-frame"]').locator("main"),
    ).toHaveText(sentinel, { timeout: 20_000 });
    await shoot(page, "g-app");

    await openPost();
    await thread
      .getByTestId("chats-message-body")
      .getByRole("button", { name: "Open Workout log", exact: true })
      .click();
    await expect(page.getByRole("region", { name: "Workout log", exact: true })).toBeVisible();
    await shoot(page, "h-collection");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
