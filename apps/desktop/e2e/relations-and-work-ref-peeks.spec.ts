import { expect, test, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  trustOpenWorkspace,
  writeWorkspaceFiles,
  openChatsView,
} from "./helpers/workspace";

const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";

const REC_PROJECT = "rec_projlaunch2222222222222222";
const REC_LOGIN = "rec_tasklogin22222222222222222";
const REC_AUTH = "rec_taskauth222222222222222222";
const REC_DOCS = "rec_taskdocs222222222222222222";
const REC_BILLING = "rec_taskbill222222222222222222";
const REC_MISSING = "rec_missingrecord2222222222222";
const REC_HOTEL = "rec_bookhotel22222222222222222";

async function expectUnclippedPeek(page: Page, testId: string): Promise<void> {
  const inner = page.getByTestId(testId).locator(":scope > span");
  await expect(inner).toBeVisible();
  const { scrollHeight, clientHeight } = await inner.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight + 1);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOT_DIR === "") return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(async (value) => {
      document.documentElement.setAttribute("data-theme", value);
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, theme);
    await waitForVisibleAnimations(page);
    await page.screenshot({ path: join(SHOT_DIR, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
}

test("relation chips peek in place, open related records with Back navigation, and still edit via the edit button", async () => {
  test.setTimeout(180_000);
  if (SHOT_DIR !== "") await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await seedWorkspaceManifest(temp, "relation-peeks");
    await writeWorkspaceFiles(temp, [
      {
        path: "Projects/collection.yaml",
        contents: [
          "version: 1",
          "name: Projects",
          "fields:",
          "  title:",
          "    type: text",
          "  status:",
          "    type: select",
          "    options: [Planned, Active, Done]",
          "    colors:",
          "      Active: teal",
          "views:",
          "  - name: Table",
          "    kind: table",
          "",
        ].join("\n"),
      },
      {
        path: "Projects/Q4 Launch.md",
        contents: [
          "---",
          `id: ${REC_PROJECT}`,
          "title: Q4 Launch",
          "status: Active",
          "---",
          "",
          "Ship the core workspace features on schedule.",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/collection.yaml",
        contents: [
          "version: 1",
          "name: Tasks",
          "fields:",
          "  title:",
          "    type: text",
          "  status:",
          "    type: select",
          "    options: [Todo, Doing, Done]",
          "  Project:",
          "    type: relation",
          "    collection: Projects",
          "    many: false",
          "  Depends on:",
          "    type: relation",
          "    collection: Tasks",
          "    many: true",
          "  Archived:",
          "    type: relation",
          "    collection: Archive",
          "    many: false",
          "views:",
          "  - name: Table",
          "    kind: table",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/Auth spec.md",
        contents: [
          "---",
          `id: ${REC_AUTH}`,
          "title: Auth spec",
          "status: Done",
          "---",
          "",
          "Signed tokens stay on the server.",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/Docs spec.md",
        contents: [
          "---",
          `id: ${REC_DOCS}`,
          "title: Docs spec",
          "status: Todo",
          "---",
          "",
          "Document the workspace sign-in flow.",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/Billing integration checklist.md",
        contents: [
          "---",
          `id: ${REC_BILLING}`,
          "title: Billing integration checklist",
          "status: Todo",
          "---",
          "",
          "Verify invoice webhook retries.",
          "",
        ].join("\n"),
      },
      {
        path: "Archive/Retired.md",
        contents: ["---", `id: ${REC_MISSING}`, "title: Retired spec", "---", ""].join("\n"),
      },
      {
        path: "Tasks/Ship login.md",
        contents: [
          "---",
          `id: ${REC_LOGIN}`,
          "title: Ship login",
          "status: Doing",
          `Project: ${REC_PROJECT}`,
          `Depends on: [${REC_AUTH}, ${REC_DOCS}, ${REC_BILLING}]`,
          `Archived: ${REC_MISSING}`,
          "---",
          "",
          "Finish sign-in flow and tests.",
          "",
        ].join("\n"),
      },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    const tasksRow = explorerRow(page, "Tasks");
    await expect(tasksRow).toHaveAttribute("data-collection", "true", { timeout: 20_000 });
    await tasksRow.click();

    const row = page.locator('[role="row"][data-index]').filter({ hasText: "Ship login" });
    await expect(row).toBeVisible({ timeout: 30_000 });

    // Hovering a relation chip in the table shows a compact peek without opening the record.
    const tableProjectChip = row.getByRole("link", { name: "Q4 Launch" });
    await expect(tableProjectChip).toBeVisible({ timeout: 20_000 });
    await tableProjectChip.hover();
    const peek = page.getByTestId("relation-peek-card");
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Q4 Launch");
    await expect(peek).toContainText("Projects");
    await expect(peek).toContainText("Active");
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();
    await page.mouse.move(0, 0);

    // Keyboard navigation in TableView: Space focuses the relation chip & opens its peek,
    // ArrowRight cycles multi-relation chips, and Enter opens the focused record.
    const grid = page.getByRole("grid");
    const shipIndex = Number(await row.getAttribute("data-index"));
    await grid.focus();
    for (let step = 0; step <= shipIndex; step += 1) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Space");
    await expect(tableProjectChip).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-keyboard-nav", "");
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Q4 Launch");
    await expectUnclippedPeek(page, "relation-peek-card");
    await shoot(page, "followup2-table-relation-kbd-peek");

    // First Escape closes the peek while keeping focus on the chip; second returns to the grid.
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();
    await expect(tableProjectChip).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(grid).toBeFocused();

    // Overflowing multi-relation cell: Space focuses the first chip, ArrowRight reveals and cycles
    // to the clipped third chip inside the 200px column, and Enter opens it.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Space");
    const authChip = row.getByRole("link", { name: "Auth spec" });
    const docsChip = row.getByRole("link", { name: "Docs spec" });
    const billingChip = row.getByRole("link", { name: "Billing integration checklist" });
    await expect(authChip).toBeFocused();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Auth spec");
    await page.keyboard.press("ArrowRight");
    await expect(docsChip).toBeFocused();
    await expect(peek).toContainText("Docs spec", { timeout: 10_000 });
    await page.keyboard.press("ArrowRight");
    await expect(billingChip).toBeFocused();
    await expect(peek).toContainText("Billing integration checklist", { timeout: 10_000 });
    const dependsCell = row.locator('[role="gridcell"][aria-selected="true"]');
    const [cellBox, chipBox] = await Promise.all([
      dependsCell.boundingBox(),
      billingChip.boundingBox(),
    ]);
    expect(cellBox).not.toBeNull();
    expect(chipBox).not.toBeNull();
    expect(chipBox!.x).toBeGreaterThanOrEqual(cellBox!.x - 1);
    expect(chipBox!.x).toBeLessThan(cellBox!.x + cellBox!.width);
    await page.keyboard.press("Enter");

    const panel = page.getByTestId("collection-record-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel).toHaveAttribute("aria-label", "Billing integration checklist", {
      timeout: 15_000,
    });
    await panel.getByRole("button", { name: "Back to Ship login" }).click();
    await expect(panel).toHaveAttribute("aria-label", "Ship login", { timeout: 15_000 });

    const projectChip = panel.getByRole("link", { name: "Q4 Launch" });
    await expect(projectChip).toBeVisible({ timeout: 30_000 });
    await projectChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Q4 Launch");
    await expect(peek).toContainText("Projects");
    await expect(peek).toContainText("Active");
    await expect(peek).toContainText("Ship the core workspace features on schedule.");
    await expectUnclippedPeek(page, "relation-peek-card");
    await shoot(page, "move2-relation-peek");

    // First Escape closes only the peek card, leaving RecordPanel open.
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();
    await expect(panel).toBeVisible();

    // Clicking the relation chip opens Q4 Launch in Projects with Back navigation.
    await projectChip.click();
    await expect(panel).toHaveAttribute("aria-label", "Q4 Launch", { timeout: 15_000 });
    const backBtn = panel.getByRole("button", { name: "Back to Ship login" });
    await expect(backBtn).toBeVisible();
    await shoot(page, "move2-relation-open-back");

    // Back returns directly to Tasks with Ship login open.
    await backBtn.click();
    await expect(panel).toHaveAttribute("aria-label", "Ship login", { timeout: 15_000 });

    // Same-Collection relation hop and Back navigation.
    await panel.getByRole("link", { name: "Auth spec" }).click();
    await expect(panel).toHaveAttribute("aria-label", "Auth spec", { timeout: 15_000 });
    await panel.getByRole("button", { name: "Back to Ship login" }).click();
    await expect(panel).toHaveAttribute("aria-label", "Ship login", { timeout: 15_000 });

    // Missing relation target shows Unavailable honestly.
    const missingChip = panel.getByRole("link", { name: "Unavailable" });
    await expect(missingChip).toBeVisible();
    await missingChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Unavailable");
    await page.keyboard.press("Escape");

    // Edit affordance still opens RelationPicker.
    const projectRow = panel.locator('[data-property="Project"]');
    await projectRow.hover();
    await projectRow.getByRole("button", { name: "Edit Project" }).click();
    await expect(page.getByRole("listbox", { name: "Records in Projects" })).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("interactive chat WorkRef chips show contextual peeks for Pages, records, and apps", async () => {
  test.setTimeout(180_000);
  if (SHOT_DIR !== "") await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await mkdir(join(temp.rootPath, "plans"), { recursive: true });
    await writeFile(
      join(temp.rootPath, "plans", "trip.md"),
      "---\ntitle: Kyoto itinerary\n---\n\n# Kyoto itinerary\n\nMorning train leaves at 08:30 from Tokyo station.\n",
    );
    await mkdir(join(temp.rootPath, "Workouts"), { recursive: true });
    await writeFile(
      join(temp.rootPath, "Workouts", "index.html"),
      "<!doctype html><title>Workout tracker</title><main>Log sets.</main>",
    );
    await writeFile(
      join(temp.rootPath, "Workouts", "app.publish.json"),
      JSON.stringify({
        entryPath: "index.html",
        dataset: {
          kind: "dataset",
          datasetPath: "Workout log/dataset.json",
          operations: ["list"],
        },
      }),
    );
    await writeWorkspaceFiles(temp, [
      {
        path: "Tasks/collection.yaml",
        contents: [
          "version: 1",
          "name: Trip tasks",
          "fields:",
          "  title:",
          "    type: text",
          "  status:",
          "    type: select",
          "    options: [Todo, Doing, Done]",
          "  Announce:",
          "    type: button",
          "views:",
          "  - name: Table",
          "    kind: table",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/automations.yaml",
        contents: [
          "version: 1",
          "automations:",
          "  - id: announce",
          "    name: Announce task",
          "    when: { button: Announce }",
          "    do:",
          "      - post: 'Shipped {record.title}'",
          "        group: Planning",
          "",
        ].join("\n"),
      },
      {
        path: "Tasks/Book hotel.md",
        contents: [
          "---",
          `id: ${REC_HOTEL}`,
          "title: Book hotel",
          "status: Doing",
          "---",
          "",
          "Compare two ryokans near Gion.",
          "",
        ].join("\n"),
      },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const main = page.locator("main");
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await expect(explorerRow(page, "Tasks")).toHaveAttribute("data-collection", "true", {
      timeout: 20_000,
    });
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
    if (listed.kind !== "list" || !listed.datasets[0]?.datasetPath) {
      throw Error("Expected the new Collection.");
    }
    const dataFolder = listed.datasets[0].datasetPath.replace(/\/?dataset\.json$/u, "");

    const cli = async (...args: string[]) =>
      JSON.parse((await runDohcCli(temp, [...args, "--as-agent", "--json"])).stdout);
    await cli("chat", "create-group", "Planning", "--type", "posts");
    const pageLink = await cli("chat", "link", "--path", "plans/trip.md");
    const recordLink = await cli("chat", "link", "--path", "Tasks/Book hotel.md");
    const appLink = await cli("chat", "link", "--path", "Workouts");
    const dataLink = await cli("chat", "link", "--path", dataFolder);
    await cli(
      "chat",
      "post",
      "Planning",
      "--agent",
      "Nova",
      "--title",
      "Trip review",
      `Review ${pageLink.link}, ${recordLink.link}, ${appLink.link}, and ${dataLink.link}.`,
    );

    await explorerRow(page, "Tasks").click();
    const taskRow = page.locator('[role="row"][data-index]').filter({ hasText: "Book hotel" });
    await expect(taskRow).toBeVisible({ timeout: 30_000 });
    await taskRow.getByRole("button", { name: "Announce" }).click();

    await openChatsView(page);
    await page.getByTestId("chats-channel").filter({ hasText: "Planning" }).click();
    const card = main.getByTestId("chats-post-card").filter({ hasText: "Trip review" });
    await expect(card).toBeVisible({ timeout: 30_000 });

    // Interactive WorkRef chips directly inside PostCard peek and open without opening the post.
    const cardPageChip = card.getByRole("button", { name: "Open trip.md", exact: true });
    await expect(cardPageChip).toBeVisible({ timeout: 20_000 });
    await cardPageChip.hover();
    const peek = page.getByTestId("work-ref-peek-card");
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Kyoto itinerary");
    await expect(peek).toContainText("Morning train leaves at 08:30 from Tokyo station.");
    await expectUnclippedPeek(page, "work-ref-peek-card");
    await shoot(page, "followup2-postcard-workref-peek");
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();

    // AutomationBadge on the automation's post uses top-layer PeekCard and opens automations.yaml without opening the post.
    const autoCard = main.getByTestId("chats-post-card").filter({ hasText: "Shipped Book hotel" });
    await expect(autoCard).toBeVisible({ timeout: 30_000 });
    const autoBadge = autoCard.getByTestId("chats-post-automation-badge");
    await autoBadge.hover();
    const autoTooltip = page.getByRole("tooltip");
    await expect(autoTooltip).toBeVisible({ timeout: 10_000 });
    await expect(autoTooltip).toContainText("Announce task");
    await expect(autoTooltip).toContainText("Ran on your computer");
    await shoot(page, "followup2-automation-peek");
    await page.keyboard.press("Escape");
    await expect(autoTooltip).toBeHidden();
    await autoBadge.click();
    await expect(page.getByText("name: Announce task")).toBeVisible({ timeout: 20_000 });

    // Return to Planning, verify clicking WorkRef chip inside PostCard opens the file directly without opening the post.
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "Planning" })
      .click();
    await expect(cardPageChip).toBeVisible({ timeout: 20_000 });
    await cardPageChip.click();
    await expect(page.getByText("Morning train leaves at 08:30 from Tokyo station.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(main.getByTestId("chats-thread-view")).toBeHidden();

    // Return to Planning and click chats-thread directly to verify existing feed-opening locators work without interception.
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "Planning" })
      .click();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByTestId("chats-thread").click();

    const thread = main.getByTestId("chats-thread-view");
    const body = thread.getByTestId("chats-message-body");
    const pageChip = body.getByRole("button", { name: "Open trip.md", exact: true });
    await expect(pageChip).toBeVisible({ timeout: 20_000 });

    // Page WorkRef peek.
    await pageChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Kyoto itinerary");
    await expect(peek).toContainText("Morning train leaves at 08:30 from Tokyo station.");
    await expectUnclippedPeek(page, "work-ref-peek-card");
    await shoot(page, "move2-workref-page-peek");

    // Escape closes only the peek and leaves the chat thread open.
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();
    await expect(thread).toBeVisible();

    // Record WorkRef peek.
    const recordChip = body.getByRole("button", { name: "Open Book hotel.md", exact: true });
    await recordChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Book hotel");
    await expect(peek).toContainText("Trip tasks");
    await expect(peek).toContainText("Doing");
    await expect(peek).toContainText("Compare two ryokans near Gion.");
    await expectUnclippedPeek(page, "work-ref-peek-card");
    await shoot(page, "move2-workref-record-peek");
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();

    // App WorkRef peek with declaredCollections.
    const appChip = body.getByRole("button", { name: "Open Workouts", exact: true });
    await appChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Workouts");
    await expect(peek).toContainText("Workspace app");
    await expect(peek).toContainText("Workout log");
    await expectUnclippedPeek(page, "work-ref-peek-card");
    await shoot(page, "peek-app-declared-collections");
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();

    // Transactional Collection (data) WorkRef peek.
    const dataChip = body.getByRole("button", { name: "Open Workout log", exact: true });
    await dataChip.hover();
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText("Workout log");
    await expectUnclippedPeek(page, "work-ref-peek-card");
    await shoot(page, "peek-data-collection");
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();

    // Migrated AgentBadge PeekCard still opens cleanly.
    const agentBadge = thread.getByTestId("chats-message-agent-badge").first();
    await agentBadge.hover();
    await expect(page.getByRole("tooltip")).toContainText("Nova");
    await page.keyboard.press("Escape");

    // Clicking the Page chip opens the Page and closes any peek.
    await pageChip.click();
    await expect(page.getByText("Morning train leaves at 08:30 from Tokyo station.")).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
