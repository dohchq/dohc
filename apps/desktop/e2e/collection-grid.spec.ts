import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import { editCell, fieldCells } from "./helpers/dataCollection";
import { holdSystemClipboard } from "./helpers/systemClipboard";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  widgetMenu,
} from "./helpers/workspace";

test("a spreadsheet pasted on paper stays editable and reusable after restart", async ({}, info) => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await page.getByRole("button", { name: "Create folder and canvas" }).click();
    const paper = page.locator("[data-current-canvas] .cv-stage");
    const dialog = page.getByRole("dialog", { name: "Paste as table" });
    const cells =
      'SKU\tCount\tDue\tNotes\r\n007\t-3\t03/04/26\t"Desk\n6"" pot"\r\n008\t\t04/05/26\t=1+1\r\n';
    async function paste(excel: boolean) {
      await paper.click({ position: { x: 250, y: 210 } });
      await holdSystemClipboard(info, async (remainingMs) => {
        await app.evaluate(
          ({ clipboard, nativeImage }, { text, excel }) => {
            clipboard.write({
              text,
              html: excel
                ? '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><table><tr><td>SKU</td></tr></table></html>'
                : '<table><tr><td data-sheets-value="{}">SKU</td></tr></table>',
              ...(excel && {
                image: nativeImage.createFromBitmap(Buffer.alloc(16, 255), { width: 2, height: 2 }),
              }),
            });
          },
          { text: cells, excel },
        );
        await page.keyboard.press("ControlOrMeta+v");
        await expect(dialog).toBeVisible({ timeout: remainingMs() });
      });
    }
    await paste(false);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator(".cv-welcome")).toBeVisible();
    await paste(true);
    const headers = dialog.getByRole("checkbox", { name: "Use first row as headers" });
    await expect(headers).toBeChecked();
    await headers.uncheck();
    await expect(dialog.getByLabel("Column 2 type")).toHaveValue("text");
    await headers.check();
    await expect(dialog.getByLabel("Column 1 type")).toHaveValue("text");
    await expect(dialog.getByLabel("Column 2 type")).toHaveValue("number");
    await expect(dialog.getByLabel("Column 3 type")).toHaveValue("text");
    await dialog.getByLabel("Table name").fill("Deliveries");
    await dialog.getByLabel("Column 3 name").fill("Delivery");
    await page.screenshot({ path: info.outputPath("review.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "Create table" }).click();
    await expect(dialog).toBeHidden({ timeout: 30000 });
    const list = canvasWidget(page, "Deliveries");
    const codes = await fieldCells(list, "SKU");
    await expect(codes).toHaveText(["007", "008"]);
    await expect(await fieldCells(list, "Delivery")).toHaveText(["03/04/26", "04/05/26"]);
    await editCell(list, codes.first(), "009");
    await expect(codes).toHaveText(["009", "008"]);
    await codes.first().click();
    await page.keyboard.press("ControlOrMeta+a");
    await holdSystemClipboard(info, async (remainingMs) => {
      await page.keyboard.press("ControlOrMeta+c");
      await expect
        .poll(
          () => app.evaluate(({ clipboard }) => clipboard.readText().replaceAll("\r\n", "\n")),
          { timeout: remainingMs() },
        )
        .toBe('009\t-3\t03/04/26\t"Desk\n6"" pot"\n008\t\t04/05/26\t\'=1+1');
    });
    await page.keyboard.press("Escape");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    const reopened = desktop.page;
    await expect(await fieldCells(canvasWidget(reopened, "Deliveries"), "SKU")).toHaveText([
      "009",
      "008",
    ]);
    await createCanvas(reopened);
    await reopened.getByRole("button", { name: "Add", exact: true }).click();
    const picker = reopened.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("button", { name: "Table", exact: true }).click();
    await picker
      .getByRole("button", { name: "Add Deliveries, table, Deliveries", exact: true })
      .click();
    const reused = canvasWidget(reopened, "Deliveries");
    await expect(await fieldCells(reused, "SKU")).toHaveText(["009", "008"]);
    await reopened.screenshot({ path: info.outputPath("reused.png"), animations: "disabled" });
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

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
