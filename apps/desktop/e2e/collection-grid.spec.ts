import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { uiAuditSeed } from "./fixtures/uiAuditSeed";
import { launchDesktopApp } from "./helpers/desktopApp";
import { editCell, fieldCells } from "./helpers/dataCollection";
import { holdSystemClipboard } from "./helpers/systemClipboard";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  revealExplorerPath,
  sidebarChat,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("a new list gets a second field, reviews a paste, then opens a record and copies a range", async ({}, info) => {
  test.setTimeout(140_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.keyboard.press("ControlOrMeta+k");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "New Collection", exact: true })
      .click();
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Volunteers");
    await create.getByTestId("new-collection-create").click();
    const list = page.getByRole("region", { name: "Volunteers", exact: true });
    const grid = list.getByRole("grid");
    const action = (name: string) => grid.getByRole("button", { name, exact: true });
    await action("Add field").click();
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByRole("textbox", { name: "Name", exact: true }).fill("Role");
    await fields.getByRole("button", { name: "Review change", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Review Collection change" });
    await review.getByLabel("I reviewed this change and its effect on existing data").check();
    await review.getByRole("button", { name: "Approve change", exact: true }).click();
    await expect(review).toBeHidden();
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

    // After a different record opens, the message must still point to Linh.
    await action("Open Linh").click();
    await expect(panel).toContainText("Artist");
    const general = await sidebarChat(page, /general/i);
    await general.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open beside" }).click();
    const draft = page.getByTestId("chats-new-thread-composer");
    const request = "Check this role.";
    await draft.fill(request);
    const add = page.getByRole("button", { name: /^Reference Record in Volunteers/ });
    await add.click();
    const links = page.getByRole("list", { name: "Added links and files" });
    await expect(links).toContainText("Record in Volunteers");
    await links.getByRole("button", { name: "Remove link" }).click();
    await expect(links).toBeHidden();
    await expect(draft).toHaveValue(request);
    await add.click();
    await expect(links).toContainText("Record in Volunteers");
    await expect(add).toBeHidden();
    await draft.press("Enter");
    await expect(links).toBeHidden();
    await panel.getByRole("button", { name: "Close record" }).click();
    await action("Open Zoë").click();
    await expect(panel).toContainText("Lead");
    await page.getByRole("button", { name: "Open Record in Volunteers" }).click();
    await expect(panel).toContainText("Artist");
    await waitForCliEndpoint(workspace.homeDir);
    const { stdout } = await runDohcCli(workspace, ["--json", "chat", "show", "general"]);
    expect(stdout).toContain(request);
    expect(stdout).not.toContain("Artist");
    const reference = stdout.match(/@\[work:([A-Za-z0-9_-]{43})\]/)?.[1];
    if (!reference) throw new Error("Missing record link in General.");
    const result = await runDohcCli(workspace, ["links", "work", "--json", "--", reference]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      links: [
        {
          reference,
          open: { to: "data", datasetPath: "Volunteers/dataset.json", recordId: expect.anything() },
        },
      ],
    });
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("a change to the 250th document stays in view after a refresh", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const files = Array.from({ length: 300 }, (_, index) => {
      const name = "Pass " + String(index + 1).padStart(3, "0");
      return {
        path: "Itinerary/" + name + ".md",
        contents:
          '---\nName: "' +
          name +
          '"\nDay: 2026-03-25\nStatus: Idea\nArea: Uji\nCost: ' +
          index +
          "\nBooked by: Ada\n---\n",
      };
    });
    await writeWorkspaceFiles(workspace, [
      uiAuditSeed.find((file) => file.path === "Itinerary/collection.yaml")!,
      ...files,
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await revealExplorerPath(page, "Itinerary");
    await expect(explorerRow(page, "Itinerary")).toHaveAttribute("data-collection", "true", {
      timeout: 45000,
    });
    await explorerRow(page, "Itinerary").click();
    const grid = page
      .getByRole("grid")
      .filter({ has: page.getByRole("columnheader", { name: /Booked by/i }) });
    await expect(grid).toBeVisible({ timeout: 45000 });
    for (let i = 0; i < 3 && Number(await grid.getAttribute("aria-rowcount")) < 251; i++) {
      const count = await grid.getAttribute("aria-rowcount");
      await grid.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(grid).not.toHaveAttribute("aria-rowcount", String(count));
    }
    const row = grid.locator('[data-index="249"]');
    await grid.evaluate((element) => {
      const height = element.querySelector("[data-index]")!.getBoundingClientRect().height;
      element.scrollTop = 243 * height;
    });
    await expect(row).toContainText("Pass 250");
    const field = row.getByRole("gridcell").filter({ hasText: "Ada" });
    await field.scrollIntoViewIfNeeded();
    const top = await grid.evaluate((element) => element.scrollTop);
    await editCell(grid, field, "Ada Liu");
    await expect
      .poll(() => readFile(join(workspace.rootPath, "Itinerary", "Pass 250.md"), "utf8"), {
        timeout: 30000,
      })
      .toContain("Ada Liu");
    await expect(page.getByRole("button", { name: /Undo last edit/ }).first()).toBeEnabled({
      timeout: 14000,
    });
    await expect(row).toContainText("Ada Liu");
    await expect(grid.locator("[data-active]")).toHaveText("Ada");
    expect(await grid.evaluate((element) => element.scrollTop)).toBe(top);

    const start = (await row.locator('[data-table-column="0"]').boundingBox())!;
    const box = (await grid.boundingBox())!;
    const x = start.x + start.width / 2;
    await page.mouse.move(x, start.y + start.height / 2);
    await page.mouse.down();
    try {
      await page.mouse.move(x, start.y + start.height * 1.5);
      await page.mouse.move(x, box.y + box.height + 2, { steps: 6 });
      await expect
        .poll(() => grid.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(top + start.height * 2);
    } finally {
      await page.mouse.up();
    }
    await expect(grid.locator("[data-active]")).toBeInViewport();
    await expect(grid.locator("[data-cell-editor]")).toHaveCount(0);
    await expect(grid.locator('[aria-selected="true"]').first()).toBeAttached();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
