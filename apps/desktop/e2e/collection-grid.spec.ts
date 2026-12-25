import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import { editCell, fieldCells } from "./helpers/dataCollection";
import { holdSystemClipboard } from "./helpers/systemClipboard";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  widgetMenu,
} from "./helpers/workspace";

test("a new list gets a second field, reviews a paste, then opens a record and copies a range", async ({}, info) => {
  test.setTimeout(140_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const list = await createCanvasList(page, "Volunteers");
    const grid = list.getByRole("grid");
    const action = (name: string) => grid.getByRole("button", { name, exact: true });
    await widgetMenu(list, "Fields and names");
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByRole("textbox", { name: "Name", exact: true }).fill("Role");
    await fields.getByRole("button", { name: "Add field", exact: true }).click();
    await expect(fields).toBeHidden();
    const roles = await fieldCells(list, "Role");
    await action("Add record").click();
    const input = list.locator("[data-cell-editor] input");
    await input.fill("Initial");
    await input.press("Enter");
    const names = await fieldCells(list, "Name");
    await expect(names).toHaveText(["Initial"]);
    await page.keyboard.press("Escape");
    await names.first().click();
    await expect(grid).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await expect(grid.locator('[aria-selected="true"]')).toHaveCount(2);
    const preview = page.getByRole("dialog", { name: "Paste as new records" });
    await holdSystemClipboard(info, async (remainingMs) => {
      await app.evaluate(({ clipboard }) =>
        clipboard.writeText("Name\tRole\r\nLinh\tArtist\r\nZoë\tLead"),
      );
      await page.keyboard.press("ControlOrMeta+v");
      await expect(preview).toBeVisible({ timeout: remainingMs() });
    });
    await expect(preview.getByLabel("Field for column 1").locator("option:checked")).toHaveText(
      "Name (text)",
    );
    await expect(preview.getByLabel("Field for column 2").locator("option:checked")).toHaveText(
      "Role (text)",
    );
    await expect(preview.getByText("3 rows", { exact: true })).toBeVisible();
    await preview.getByRole("checkbox", { name: /first row contains/ }).check();
    await expect(preview.getByText("2 rows", { exact: true })).toBeVisible();
    await expect(names).toHaveCount(1);
    await preview.getByRole("button", { name: "Add 2 records" }).click();
    await expect(preview.getByText("2 saved", { exact: true })).toBeVisible();
    await preview.getByRole("button", { name: "Close", exact: true }).click();
    await expect(names).toHaveCount(3);
    await expect(roles.filter({ hasText: "Artist" })).toHaveCount(1);
    await expect(roles.filter({ hasText: "Lead" })).toHaveCount(1);
    await expect(grid).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("ControlOrMeta+Shift+End");
    await expect(grid.locator('[aria-selected="true"]')).toHaveCount(6);
    const rows = await grid
      .locator("[role=row][data-index]")
      .evaluateAll((elements) =>
        elements.map((row) =>
          [...row.querySelectorAll<HTMLElement>("[data-table-column]")]
            .map((cell) => cell.innerText.trim())
            .join("\t"),
        ),
      );
    await holdSystemClipboard(info, async (remainingMs) => {
      await page.keyboard.press("ControlOrMeta+c");
      await expect
        .poll(
          () => app.evaluate(({ clipboard }) => clipboard.readText().replaceAll("\r\n", "\n")),
          { timeout: remainingMs() },
        )
        .toBe(rows.join("\n"));
    });
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(grid.locator("[data-index][aria-current]")).toHaveCount(1);
    const panel = list.getByTestId("collection-record-panel");
    await expect(panel.getByRole("button", { name: "Next record" })).toBeDisabled();
    await panel.getByRole("button", { name: "Previous record" }).click();
    await expect(grid.locator('[data-index="1"][aria-current] [data-active]')).toHaveText(
      rows[1]!.split("\t")[1]!,
    );
    await panel.getByRole("button", { name: "Next record" }).click();
    await expect(grid.locator('[data-index="2"][aria-current] [data-active]')).toHaveText(
      rows[2]!.split("\t")[1]!,
    );
    await page.keyboard.press("Escape");
    await expect(grid).toBeFocused();
    await expect(grid.locator("[data-active]")).toHaveCount(1);
    await editCell(list, roles.filter({ hasText: "Artist" }), "Designer");
    await expect(roles.filter({ hasText: "Designer" })).toHaveCount(1);
    await list.getByRole("button", { name: "Undo last edit" }).click();
    await expect(roles.filter({ hasText: "Artist" })).toHaveCount(1);
    await grid.getByRole("columnheader", { name: "Role" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: /Filter by this field/ }).click();
    await page.getByLabel("Filter value").fill("Artist");
    await page.getByLabel("Filter value").press("Enter");
    await expect(names).toHaveText(["Linh"]);
    await expect(roles).toHaveText(["Artist"]);
    await list.getByRole("button", { name: "Remove Role is Artist" }).click();
    await expect(names).toHaveCount(3);
    await action("Open Initial").click();
    await expect(grid.locator("[aria-current]")).toContainText("Initial");
    await page.keyboard.press("Escape");
    await expect(grid).toBeFocused();
    await expect(grid.locator("[aria-selected=true]").locator("..")).toContainText("Initial");

    await action("Open Linh").click();
    await expect(panel).toContainText("Artist");
    await panel.getByRole("button", { name: "Close record" }).click();
    await action("Open Zoë").click();
    await expect(panel).toContainText("Lead");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
