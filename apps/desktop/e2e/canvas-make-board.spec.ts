import { expect, test } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { editCell } from "./helpers/dataCollection";
import { fileSetTrip } from "./fixtures/fileSetTrip";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("bring a weekend trip into a board and keep its original files", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = [
      {
        path: "Ferry.md",
        contents: "# Before we sail\n\n- [x] Book the ferry\n- [ ] Collect keys\n",
      },
      { path: "Picnic.md", contents: "# Lunch\n\n- [ ] Pick up picnic boxes\n- [ ] Pack fruit\n" },
      { path: "Beach.svg", contents: fileSetTrip[1]!.contents },
    ];
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    let { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    for (const file of files) await button(file.path).click();
    await button("Start with 3 files").click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(3);
    await expect(canvas.getByText("Book the ferry", { exact: true }).first()).toBeVisible();
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("start.png"), scale: "css" });
    await button("Make a board").click();
    // One click makes the board from every task. Change starts over with the choices open.
    const first = canvasWidget(page, "File board");
    await expect(first.getByRole("list", { name: "To do", exact: true })).toContainText(
      "Pack fruit",
    );
    await expect(first.getByRole("list", { name: "Done", exact: true })).toContainText(
      "Book the ferry",
    );
    const notice = page.getByTestId("workspace-shell-notice").filter({ hasText: "Board added" });
    await expect(notice).toContainText("Board added with 4 copied tasks and 1 file.");
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("one-click.png"), scale: "css" });
    await notice.getByRole("button", { name: "Change…" }).click();
    const review = page.getByRole("dialog", { name: "Make a board" });
    await expect(review.getByText("5 cards selected")).toBeVisible();
    await expect(first).toHaveCount(0);
    const checklists = review.getByRole("button", { name: "Checklist items" });
    const byFile = review.getByRole("button", { name: "Files", exact: true });
    const include = (name: string) => review.getByRole("checkbox", { name: "Include " + name });
    await byFile.click();
    await expect(review.getByText("3 cards selected")).toBeVisible();
    await include("Picnic").uncheck();
    await checklists.click();
    await expect(review.getByText("3 cards selected")).toBeVisible();
    await expect(include("Pack fruit")).toHaveCount(0);
    await include("Collect keys").uncheck();
    await byFile.click();
    await expect(include("Picnic")).not.toBeChecked();
    await include("Picnic").check();
    await checklists.click();
    await expect(include("Collect keys")).not.toBeChecked();
    await include("Collect keys").check();
    await expect(review.getByText("5 cards selected")).toBeVisible();
    await review.getByRole("textbox", { name: "Board name" }).fill("Saturday");
    await review.screenshot({ path: test.info().outputPath("preview.png"), scale: "css" });
    await button("Create board").click();
    await expect(review).toBeHidden();
    const lists = canvas.locator('[data-cv-kind="table"]');
    const board = lists.filter({ has: page.getByRole("list", { name: "Doing", exact: true }) });
    await expect(board.getByText("Collect keys", { exact: true })).toBeVisible();
    await expect(board.getByRole("link", { name: "Open original Ferry" })).toHaveCount(2);
    await expect(board.getByRole("list", { name: "Done", exact: true })).toContainText(
      "Book the ferry",
    );
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("board.png"), scale: "css" });
    await widgetMenu(board, "Show table beside board");
    const table = lists.filter({ has: page.getByRole("grid") });
    const keysRow = table.getByRole("row").filter({ hasText: "Collect keys" });
    await expect(keysRow).toContainText("To do");
    await cameraStill(page);
    const keys = board.getByText("Collect keys", { exact: true });
    const doing = board.locator('section[aria-label="Doing"]');
    await keys.hover();
    const target = (await doing.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 16 });
    await expect(board.locator('section[aria-label="No Status"]')).toBeAttached();
    expect((await doing.boundingBox())!.x).toBeCloseTo(target.x, 0);
    await page.screenshot({ path: test.info().outputPath("drag.png"), scale: "css" });
    await page.mouse.up();
    await expect(doing).toContainText("Collect keys");
    await expect(keysRow).toContainText("Doing");
    await expect(page.locator("[data-drag-overlay]")).toBeHidden();
    await page.screenshot({ path: test.info().outputPath("paired.png"), scale: "css" });
    await board.getByRole("button", { name: "Undo last edit" }).click();
    await expect(keysRow).toContainText("To do");
    await expect(board.getByRole("list", { name: "To do", exact: true })).toContainText(
      "Collect keys",
    );
    for (const file of files)
      expect(await readFile(join(workspace.rootPath, file.path), "utf8")).toEqual(file.contents);
    const beach = board.getByRole("link", { name: "Open original Beach.svg" });
    const picture = beach.locator("img");
    await expect(picture).toHaveJSProperty("naturalWidth", 384);
    await widgetMenu(canvasWidget(page, "Beach.svg"), "Remove from canvas");
    await beach.focus();
    await writeFile(
      join(workspace.rootPath, "Beach.svg"),
      fileSetTrip[1]!.contents.replace('width="384"', 'width="192"'),
    );
    await expect(picture).toHaveJSProperty("naturalWidth", 192);
    await expect(beach).toBeFocused();
    await page.evaluate(async () => {
      const api = window.dohcDesktop!;
      const { workspaceId } = (await api.getWorkspaceRegistry()).workspaces[0]!;
      await api.moveWorkspacePath({ workspaceId, fromPath: "Ferry.md", toPath: "Crossing.md" });
    });
    await expect(canvasWidget(page, "Crossing")).toBeVisible();
    await expect(board.getByRole("link", { name: "Open original Crossing" })).toHaveCount(2);
    await writeWorkspaceFiles(workspace, [{ path: "Ferry.md", contents: "A different booking." }]);
    await expect(table.getByRole("link", { name: "Open original Crossing" })).toHaveCount(2);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    page = desktop.page;
    await expect(canvasWidget(page, "Saturday")).toHaveCount(2);
    await createCanvas(page);
    await button("Add").click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("button", { name: "Board", exact: true }).click();
    await picker
      .getByRole("button", { name: "Add Saturday, table, Saturday", exact: true })
      .click();
    const reused = canvasWidget(page, "Saturday");
    const original = reused.getByRole("link", { name: "Open original Crossing" }).first();
    await original.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(original).toBeFocused();
    await expect(original).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Enter");
    await expect(canvasWidget(page, "Crossing")).toContainText("Book the ferry");
    await expect(canvasWidget(page, "Ferry")).toHaveCount(0);
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("reused.png"), scale: "css" });
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("a board skips a restricted checklist and suggests a usable name", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Errands.md", contents: "- [ ] Tickets\n" },
      { path: "Quiet.md", contents: "- [ ] Private cost\n" },
      {
        path: ".dohc/visibility.toml",
        contents: '[[rule]]\npath = "Quiet.md"\nexport = "redacted"\n',
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    await button("Canvas").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const title = "Track / Sound: " + "海".repeat(46);
    const input = page.getByRole("textbox", { name: "Canvas name" });
    await input.fill(title);
    await input.press("Enter");
    await expect(button(title)).toBeVisible();
    await placeCanvasFile(page, "Errands.md");
    await placeCanvasFile(page, "Quiet.md");
    await button("Make a board").click();
    const review = page.getByRole("dialog", { name: "Make a board" });
    // A note it can't copy from opens the choices, with the reason.
    await expect(review.getByRole("alert")).toContainText("Quiet");
    const name = await review.getByRole("textbox", { name: "Board name" }).inputValue();
    await expect(review).not.toContainText("Private cost");
    await button("Files").click();
    await review.getByRole("checkbox", { name: "Include Quiet" }).uncheck();
    await button("Checklist items").click();
    await expect(review.getByText("1 card selected")).toBeVisible();
    await button("Create board").click();
    const board = canvasWidget(page, name);
    await expect(board).toContainText("Tickets");
    await expect(board).not.toContainText("Private cost");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("drop files on an empty canvas and make a board from just two piles", async () => {
  test.setTimeout(90_000);
  const workspace = await createTempWorkspace();
  const desktop = await launchDesktopApp({ workspace });
  try {
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Create folder and canvas").click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.getByText("Start typing", { exact: false })).toBeVisible();
    await expect(button("Make a board")).toHaveCount(0);
    const session = await page.context().newCDPSession(page);
    for (const [i, name] of ["Harbour", "Station", "Notes"].entries()) {
      const file = join(workspace.baseDir, name + ".md");
      await writeFile(file, "The " + name + " stop.");
      for (const type of ["dragEnter", "dragOver", "drop"] as const)
        await session.send("Input.dispatchDragEvent", {
          type,
          x: 180 + 430 * i,
          y: 270,
          data: { items: [], files: [file], dragOperationsMask: 1 },
        });
      await expect(canvasWidget(page, name)).toContainText("The " + name + " stop.");
      await cameraStill(page);
    }
    await session.detach();
    for (const name of ["Harbour", "Station"]) {
      await canvasWidget(page, name).locator(".cv-heading").hover();
      await button("Select " + name).click();
    }
    await page.screenshot({ path: test.info().outputPath("piles.png"), scale: "css" });
    await button("Make a board").click();
    const notice = page.getByTestId("workspace-shell-notice").filter({ hasText: "Board added" });
    await expect(notice).toContainText("Board added with 2 files.");
    await notice.getByRole("button", { name: "Change…" }).click();
    const review = page.getByRole("dialog", { name: "Make a board" });
    await expect(review.getByText("2 cards selected")).toBeVisible();
    await expect(review.getByRole("checkbox", { name: "Include Notes" })).toHaveCount(0);
    await button("Canvas columns").click();
    await review.getByRole("textbox", { name: "Column 1 name" }).fill("Visit");
    await review.getByRole("textbox", { name: "Column 2 name" }).fill("Seen");
    await review.getByRole("textbox", { name: "Board name" }).fill("Location scout");
    await button("Create board").click();
    const board = canvasWidget(page, "Location scout");
    await expect(board.getByRole("list", { name: "Visit" })).toContainText("Harbour");
    await expect(board.getByRole("list", { name: "Seen" })).toContainText("Station");
    await expect(board.getByText("Notes")).toHaveCount(0);
    await notice.getByRole("button", { name: "Undo" }).click();
    await expect(board).toHaveCount(0);
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(3);
    const said = (text: string) =>
      page.getByTestId("workspace-shell-notice").filter({ hasText: text });
    await expect(said("Location scout is archived.")).toBeVisible();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    await expect(board.getByRole("list", { name: "Visit" })).toContainText("Harbour");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(board).toHaveCount(0);
    await expect(said("Location scout is archived.")).toBeVisible();
    // A board someone worked on outlives Undo.
    await button("Make a board").click();
    const worked = canvasWidget(page, "File board 2");
    const card = worked.getByText("Harbour", { exact: true });
    await expect(card).toBeVisible();
    await cameraStill(page);
    const doing = worked.locator('section[aria-label="Doing"]');
    await card.hover();
    const target = (await doing.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 16 });
    await page.mouse.up();
    await expect(doing).toContainText("Harbour");
    await notice.getByRole("button", { name: "Undo" }).click();
    await expect(worked).toHaveCount(0);
    await expect(said("File board 2 is still in your Library.")).toBeVisible();
    await button("Add").click();
    await button("Board").click();
    await expect(button("Add Location scout, table, Location scout")).toHaveCount(0);
    await button("Add File board 2, table, File board 2").click();
    await expect(doing).toContainText("Harbour");
    // So does one with a card placed on its own.
    await button("Make a board").click();
    const pinned = canvasWidget(page, "File board 3");
    await pinned.getByText("Station", { exact: true }).click();
    await button("Add to canvas").click();
    const record = page.getByTestId("canvas-record");
    await expect(record).toContainText("Station");
    await notice.getByRole("button", { name: "Undo" }).click();
    await expect(said("File board 3 is still in your Library.")).toBeVisible();
    await expect(record).toContainText("Station");
    // An archived list can come back from Files at any time.
    const archived = await openHomeFile(page, "Location scout/dataset.json");
    await archived.getByRole("button", { name: /^Restore/ }).click();
    await expect(archived).toContainText("Harbour");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("taking a board back from other canvases keeps its list and its choices", async () => {
  test.setTimeout(90_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Crossing.md", contents: "- [ ] Ferry\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const said = (text: string) =>
      page.getByTestId("workspace-shell-notice").filter({ hasText: text });
    const undo = () => page.keyboard.press("ControlOrMeta+z");
    const canvas = page.locator("[data-current-canvas]");
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    await button("Crossing.md").click();
    await button("Start with 1 file").click();
    const first = (await canvas.getAttribute("aria-label"))!;
    await button("Make a board").click();
    const board = canvasWidget(page, "File board");
    await expect(board).toContainText("Ferry");
    // Its list goes on a second canvas and comes off again.
    const second = await createCanvas(page);
    await button("Add").click();
    await button("Board").click();
    await button("Add File board, table, File board").click();
    await expect(board).toContainText("Ferry");
    await widgetMenu(board, "Remove from canvas");
    await expect(board).toHaveCount(0);
    await button(first).click();
    await expect(board).toContainText("Ferry");
    await undo();
    await expect(board).toHaveCount(0);
    await expect(said("File board is archived.")).toBeVisible();
    // Undo on the second canvas brings its widget back, and the list with it.
    await button(second).click();
    await undo();
    await expect(board.getByRole("list", { name: "To do", exact: true })).toContainText("Ferry");
    await expect(board.getByRole("button", { name: /^Restore/ })).toHaveCount(0);
    // Change… reopens the choices on a canvas that has gone to sleep since.
    await button(first).click();
    await button("Make a board").click();
    const notice = said("Board added");
    await expect(notice).toBeVisible();
    await createCanvas(page);
    await createCanvas(page);
    await notice.getByRole("button", { name: "Change…" }).click();
    await expect(canvas).toHaveAccessibleName(first);
    await expect(page.getByRole("dialog", { name: "Make a board" })).toContainText(
      "1 card selected",
    );
    await expect(said("File board 2 is archived.")).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("rehearse a change to a paired board and return to the untouched list", async () => {
  test.setTimeout(90_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Crossing.md", contents: "- [ ] Ferry\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const canvas = page.locator("[data-current-canvas]");
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    await button("Crossing.md").click();
    await button("Start with 1 file").click();
    await button("Make a board").click();
    await widgetMenu(canvasWidget(page, "File board"), "Show table beside board");
    const widgets = canvas.locator('[data-cv-kind="table"]');
    const board = widgets.filter({ has: page.getByRole("list", { name: "Doing", exact: true }) });
    const table = widgets.filter({ has: page.getByRole("grid") });
    await expect(board.getByText("Ferry", { exact: true })).toBeVisible();
    await button("Canvas").click({ button: "right" });
    await page.getByRole("menuitem", { name: /Rehearse changes/ }).click();
    const review = page.getByRole("dialog", { name: "Rehearse changes" });
    await review.getByRole("textbox", { name: "Draft name" }).fill("Rain plan");
    await review.getByRole("checkbox", { name: /File board/ }).check();
    await review.getByText("Preview all rows & fields").click();
    await expect(review.getByRole("cell").getByText("Crossing", { exact: true })).toBeVisible();
    await button("Create draft").click();
    await expect(canvas).toHaveAccessibleName("Rain plan");
    await expect(widgets).toHaveCount(2);
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("rehearsal.png"), scale: "css" });
    await expect(board.getByText("Ferry", { exact: true })).toBeVisible();
    await editCell(table, table.getByRole("gridcell", { name: "Ferry", exact: true }), "Bus");
    await expect(board.getByText("Bus", { exact: true })).toBeVisible();
    await page
      .getByRole("group", { name: "Rehearsal" })
      .getByRole("button", { name: "Compare" })
      .click();
    const compare = page.getByRole("dialog", { name: "Compare rehearsal" });
    await expect(compare).toContainText("Bus");
    const source = compare.getByRole("cell").filter({ hasText: "Crossing" });
    await expect(source.getByText("Crossing", { exact: true })).toBeVisible();
    const token = source.getByText(/^@\[work:/);
    await expect(token).toBeHidden();
    await source.getByText("Crossing", { exact: true }).click();
    await expect(token).toBeVisible();
    await button("Go to original").click();
    await expect(canvas).toHaveAccessibleName("Canvas");
    await expect(table.getByText("Ferry", { exact: true })).toBeVisible();
    await expect(board.getByText("Ferry", { exact: true })).toBeVisible();
    await expect(canvas.getByText("Bus", { exact: true })).toHaveCount(0);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
