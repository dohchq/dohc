import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Screenshot harness (@ui-audit) for a Collection at each size: empty, one
// record, many records, and long names. Light and dark. Not a regression
// test; it runs only when a shot directory is set.
const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set UI_AUDIT_SHOT_DIR to capture Collection state screenshots");

const SCHEMA = (name: string, extra = "") => `version: 1
name: ${name}
fields:
  Name:
    type: text
  Day:
    type: date
  Status:
    type: select
    options: [Idea, Booked, Done]
    colors:
      Idea: amber
      Booked: teal
  Tags:
    type: multi-select
    options: [Food, Walk, Temple]
    colors:
      Food: rose
  Cost:
    type: number
${extra}views:
  - name: Table
    kind: table
  - name: Board
    kind: board
    groupBy: Status
  - name: Calendar
    kind: calendar
    dateField: Day
`;

const LONG_FIELDS = `  A rather long field name for who confirmed the booking:
    type: text
  Notes that run on past the column:
    type: text
  Second address line for the stay:
    type: text
`;

const record = (folder: string, name: string, values: Record<string, string | number>) => ({
  path: `${folder}/${name}.md`,
  contents: `---\nName: "${name}"\n${Object.entries(values)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? JSON.stringify(value) : value}`)
    .join("\n")}\n---\n`,
});

const STATUSES = ["Idea", "Booked", "Done"];
const TAGS = ["[Food]", "[Walk, Temple]", "[]"];

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (value) => {
    document.documentElement.setAttribute("data-theme", value);
    void getComputedStyle(document.body).backgroundColor;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, theme);
  await waitForVisibleAnimations(page);
}

async function shoot(page: Page, name: string): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await setTheme(page, theme);
    await page.screenshot({ path: join(SHOT_DIR, `${name}-${theme}.png`) });
  }
  await setTheme(page, "light");
}

test("@ui-audit a Collection empty, with one record, with many, and with long names", async () => {
  test.setTimeout(300_000);
  await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await seedWorkspaceManifest(temp, "collection-state-shots");
    await writeWorkspaceFiles(temp, [
      { path: "Empty/collection.yaml", contents: SCHEMA("Empty") },
      { path: "One/collection.yaml", contents: SCHEMA("One") },
      record("One", "Tea ceremony", { Day: "2025-04-12", Status: "Booked", Cost: 3500 }),
      { path: "Many/collection.yaml", contents: SCHEMA("Many") },
      ...Array.from({ length: 60 }, (_, index) =>
        record("Many", `Stop ${String(index + 1).padStart(2, "0")}`, {
          Day: `2025-04-${String((index % 28) + 1).padStart(2, "0")}`,
          Status: STATUSES[index % 3]!,
          Cost: (index + 1) * 1250,
        }),
      ).map((file, index) => ({
        ...file,
        contents: file.contents.replace("---\n", `---\nTags: ${TAGS[index % 3]}\n`),
      })),
      { path: "Long/collection.yaml", contents: SCHEMA("Long", LONG_FIELDS) },
      record(
        "Long",
        "A dinner reservation at the small place by the river that only takes twelve guests",
        {
          Day: "2025-04-03",
          Status: "Idea",
          Cost: 1234567.5,
          "A rather long field name for who confirmed the booking": "Ana, over the phone",
          "Notes that run on past the column":
            "Ask for the counter seats, bring cash, and arrive ten minutes early",
        },
      ),
      record("Long", "Short", { Day: "2025-04-04", Status: "Done", Cost: 1e-21 }),
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    // The seeded manifest names no computer for the Collections, so keep them here.
    await openExplorerHome(page);
    const collections = page.getByRole("region", { name: "Collections", exact: true });
    await collections.getByRole("button", { name: "Use this computer", exact: true }).click();
    await expect(collections.getByTestId("collections-refusal")).toBeHidden();
    await page.getByTestId("explorer-mode-files").click();

    const view = (name: string) =>
      page.getByTestId("collection-view-switcher").getByRole("button", { name, exact: true });
    const open = async (folder: string) => {
      await expect(explorerRow(page, folder)).toHaveAttribute("data-collection", "true", {
        timeout: 20_000,
      });
      await explorerRow(page, folder).click();
      await expect(page.getByRole("grid")).toBeVisible({ timeout: 20_000 });
    };

    await open("Empty");
    await expect(page.getByTestId("collection-record-count")).toHaveText("0 records");
    await shoot(page, "collection-empty-table");

    await open("One");
    await expect(page.getByRole("button", { name: "Open Tea ceremony" })).toBeVisible({
      timeout: 20_000,
    });
    await shoot(page, "collection-one-table");
    await view("Calendar").click();
    await expect(
      page.locator(".dohc-collection-calendar .rbc-event").filter({ hasText: "Tea ceremony" }),
    ).toBeVisible();
    await shoot(page, "collection-one-calendar");
    await page.getByRole("radio", { name: "Week", exact: true }).click();
    await page.getByRole("button", { name: "Next week", exact: true }).click();
    await expect(page.getByText("13 Sun", { exact: true })).toBeVisible();
    await shoot(page, "collection-one-week");

    await open("Many");
    await expect(page.getByRole("button", { name: "Open Stop 01" })).toBeVisible({
      timeout: 20_000,
    });
    await shoot(page, "collection-many-table");
    await view("Board").click();
    await expect(page.locator('[role="listitem"][aria-label="Stop 01"]')).toBeVisible();
    await shoot(page, "collection-many-board");

    await open("Long");
    await expect(page.getByRole("button", { name: "Open Short" })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator("[data-table-fade]")).toBeVisible();
    await expect(page.getByRole("grid").getByText("1e-21", { exact: true })).toBeVisible();
    await shoot(page, "collection-long-table");
    await page.getByRole("grid").evaluate((grid) => {
      grid.scrollLeft = grid.scrollWidth;
    });
    await expect(page.locator("[data-table-fade]")).toHaveCount(0);
    await shoot(page, "collection-long-table-end");
    await view("Board").click();
    await expect(page.locator('[role="listitem"][aria-label="Short"]')).toBeVisible();
    await shoot(page, "collection-long-board");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
