import { listen, html } from "./helpers/htmlServer";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { waitForVisibleAnimations } from "./helpers/animations";
import { createRecord, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { DOCUMENT_END, LINE_END } from "./helpers/keys";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  openCanvasSettings,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceReady,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Where a widget sits on the canvas, whatever the pan and zoom.
const placed = (widget: Locator) =>
  widget.evaluate((element: HTMLElement) => {
    const at = new DOMMatrix(element.style.transform);
    return {
      x: at.e,
      y: at.f,
      width: parseFloat(element.style.width),
      height: parseFloat(element.style.height),
    };
  });

test("@canvas-feel a dragged widget lines up one gap beside its neighbor, except with the modifier", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "# Garden plan\n" },
      { path: "Shed.md", contents: "# Shed plan\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    const shed = await placeCanvasFile(page, "Shed.md");
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    const guides = page.locator("[data-current-canvas] [data-cv-guide]:not([hidden])");
    // Drag Shed until it is `off` screen pixels past one gap below Garden, level with its left edge.
    const drag = async (off: number, during: () => Promise<void>) => {
      const anchor = await placed(garden);
      const from = await placed(shed);
      const zoom = (await garden.boundingBox())!.width / anchor.width;
      const grip = (await shed.locator(".cv-grip").boundingBox())!;
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(
        x + (anchor.x - from.x) * zoom + off,
        y + (anchor.y + anchor.height + 20 - from.y) * zoom + off,
        { steps: 12 },
      );
      await during();
      await page.waitForTimeout(80); // Held still, so it isn't thrown.
      await page.mouse.up();
      await expect(guides).toHaveCount(0);
      const to = await placed(shed);
      return { x: to.x - anchor.x, y: to.y - anchor.y - anchor.height, zoom };
    };
    const snapped = await drag(5, () => expect(guides).toHaveCount(2));
    expect(snapped.x).toBeCloseTo(0, 3);
    expect(snapped.y).toBeCloseTo(20, 3);
    await page.keyboard.down("ControlOrMeta");
    const exact = await drag(5, () => expect(guides).toHaveCount(0));
    await page.keyboard.up("ControlOrMeta");
    expect(exact.x * exact.zoom).toBeCloseTo(5, 0);
    expect((exact.y - 20) * exact.zoom).toBeCloseTo(5, 0);
    // A click moves nothing, however close the neighbor is.
    const before = await placed(shed);
    await shed.locator(".cv-grip").click();
    expect(await placed(shed)).toEqual(before);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel the Undo and Redo keys take back moves and removals, and typing keeps its own", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "# Garden plan\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    await cameraStill(page);
    const grip = garden.locator(".cv-grip");
    const undo = () => page.keyboard.press("ControlOrMeta+z");
    const redo = () =>
      page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    const notice = page.getByTestId("workspace-shell-notice");
    const start = await placed(garden);

    const box = (await grip.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 90, y + 60, { steps: 8 });
    // A press while a widget is held does nothing.
    await undo();
    await page.waitForTimeout(80); // Held still, so it isn't thrown.
    await page.mouse.up();
    const dragged = await placed(garden);
    expect(dragged).not.toEqual(start);
    for (let i = 0; i < 5; i++) await grip.press("ArrowDown");
    const nudged = await placed(garden);
    expect(nudged.y).toBeGreaterThan(dragged.y);

    // Typing in the note takes back typing, and leaves the canvas alone.
    const editor = garden.getByTestId("markdown-editor");
    await editor.getByText("Garden plan").click();
    await expect(editor).toBeFocused();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(" for spring");
    await expect(editor).toContainText("Garden plan for spring");
    await undo();
    await expect(editor).not.toContainText("for spring");
    expect(await placed(garden)).toEqual(nudged);

    // The five presses are one step, and the drag before them another.
    await grip.focus();
    await undo();
    await expect.poll(() => placed(garden)).toEqual(dragged);
    await undo();
    await expect.poll(() => placed(garden)).toEqual(start);
    await redo();
    await expect.poll(() => placed(garden)).toEqual(dragged);

    await garden.getByRole("button", { name: "Widget settings" }).click();
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    await expect(garden).toHaveCount(0);
    await expect(notice).toContainText("Removed from canvas.");
    // Edit > Undo does the same as the key, and uses up the notice.
    await app.evaluate(({ BrowserWindow, Menu }) => {
      const edit = Menu.getApplicationMenu()!.items.find((item) => item.label === "Edit")!;
      const item = edit.submenu!.items.find((entry) => entry.label === "Undo")!;
      const [window] = BrowserWindow.getAllWindows();
      item.click(undefined, window, window!.webContents);
    });
    await expect(garden).toHaveCount(1);
    expect(await placed(garden)).toEqual(dragged);
    await expect(notice).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel selected widgets move, tidy and go together, each with one Undo, and typing keeps its keys", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "# Garden plan\n" },
      { path: "Shed.md", contents: "# Shed plan\n" },
      { path: "demo/index.html", contents: "<!doctype html><title>Demo</title><main>Demo</main>" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    const shed = await placeCanvasFile(page, "Shed.md");
    const demo = await placeCanvasApp(page, "demo");
    await expect(demo.getByTestId("app-view-webview")).toBeVisible();
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    const all = [garden, shed, demo];
    const places = () => Promise.all(all.map(placed));
    const selected = page.locator("[data-current-canvas] [data-cv-selected]");
    const undo = () => page.keyboard.press("ControlOrMeta+z");
    const start = await places();

    // A box from the empty corner below the first note reaches only the two notes.
    const [first, second, third] = await Promise.all(
      all.map(async (w) => (await w.boundingBox())!),
    );
    const reach = { x: second!.x + 30, y: first!.y + 40 };
    expect(first!.y).toBe(second!.y);
    expect(third!.y + third!.height).toBeLessThan(first!.y);
    await page.keyboard.down("Shift");
    await page.mouse.move(first!.x - 12, first!.y + first!.height + 12);
    await page.mouse.down();
    await page.mouse.move(reach.x, reach.y, { steps: 8 });
    await expect(page.locator("[data-current-canvas] .cv-box")).toBeVisible();
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expect(selected).toHaveCount(2);

    const grip = (await garden.locator(".cv-grip").boundingBox())!;
    await page.mouse.move(grip.x + 20, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 60, grip.y + grip.height / 2 + 70, { steps: 8 });
    await page.mouse.up();
    const moved = await places();
    const by = { x: moved[0]!.x - start[0]!.x, y: moved[0]!.y - start[0]!.y };
    expect(by.y).toBeGreaterThan(0);
    expect(moved[1]!.x - start[1]!.x).toBeCloseTo(by.x, 3);
    expect(moved[1]!.y - start[1]!.y).toBeCloseTo(by.y, 3);
    expect(moved[2]).toEqual(start[2]);
    await undo();
    await expect.poll(places).toEqual(start);

    // Arrows move what is selected, not the title bar last pressed. Tidy moves only the two selected.
    const bar = garden.locator(".cv-grip");
    await bar.click({ modifiers: ["Shift"] });
    await expect(selected).toHaveCount(1);
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
    const uneven = await places();
    expect(uneven[0]).toEqual(start[0]);
    expect(uneven[1]!.y).toBeGreaterThan(start[1]!.y);
    await bar.click({ modifiers: ["Shift"] });
    await expect(selected).toHaveCount(2);
    await page.getByRole("button", { name: "Fit selection" }).click();
    await cameraStill(page);
    await expect(garden).toBeInViewport({ ratio: 0.99 });
    await expect(shed).toBeInViewport({ ratio: 0.99 });
    await page.screenshot({ path: test.info().outputPath("selected-widgets.png") });
    await page.getByRole("button", { name: "Tidy 2 widgets" }).click();
    await expect.poll(async () => (await places())[1]).not.toEqual(uneven[1]);
    expect((await places())[2]).toEqual(start[2]);
    await undo();
    await expect.poll(places).toEqual(uneven);
    await undo();
    await expect.poll(places).toEqual(start);

    // Everything is selected, and the app in use stays.
    await page.keyboard.press("ControlOrMeta+a");
    await expect(selected).toHaveCount(3);
    await page.keyboard.press("Delete");
    await expect(garden).toHaveCount(0);
    await expect(shed).toHaveCount(0);
    await expect(demo.getByTestId("app-view-webview")).toBeVisible();
    await undo();
    await expect.poll(places).toEqual(start);

    await page.keyboard.press("Escape");
    await expect(selected).toHaveCount(0);
    await garden.getByTestId("markdown-editor").getByText("Garden plan").click();
    await page.keyboard.press("ControlOrMeta+a");
    await expect(selected).toHaveCount(0);
    await page.keyboard.press("Delete");
    await expect(garden).not.toContainText("Garden plan");
    await expect(shed).toContainText("Shed plan");
    await undo();
    await expect(garden).toContainText("Garden plan");
    expect(await places()).toEqual(start);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel a widget let go on the move slides on, and a held one stays", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "# Garden plan\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    await cameraStill(page);
    await waitForVisibleAnimations(page);
    const start = await placed(garden);
    const zoom = (await garden.boundingBox())!.width / start.width;
    // Each event says when it happened, so a slow computer can't turn a throw into a slow drag.
    const input = await page.context().newCDPSession(page);
    const toss = async (pause: number) => {
      const grip = (await garden.locator(".cv-grip").boundingBox())!;
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      let at = Date.now();
      const send = (
        type: "mousePressed" | "mouseMoved" | "mouseReleased",
        by: number,
        wait: number,
      ) =>
        input.send("Input.dispatchMouseEvent", {
          type,
          x: x - by,
          y,
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: type === "mouseMoved" ? 0 : 1,
          timestamp: (at += wait) / 1000,
        });
      await send("mousePressed", 0, 0);
      for (let i = 1; i <= 4; i++) await send("mouseMoved", i * 30, 16);
      await send("mouseReleased", 120, pause);
    };
    await toss(200);
    const held = await placed(garden);
    expect((held.x - start.x) * zoom).toBeCloseTo(-120, 0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => placed(garden)).toEqual(start);
    await waitForVisibleAnimations(page);

    await toss(8);
    // The canvas saves only where it lands, so one Undo brings it back.
    await expect.poll(async () => (await placed(garden)).x).toBeLessThan(held.x - 20 / zoom);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => placed(garden)).toEqual(start);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel an app and a web page keep running while Tidy, Undo, expand and restore move them", async () => {
  test.setTimeout(120_000);
  const { server, base } = await listen(html("<title>Seeds</title><p>Seed list</p>"));
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "# Garden plan\n" },
      { path: "demo/index.html", contents: "<!doctype html><title>Demo</title><main>Demo</main>" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("New canvas").click();
    await placeCanvasFile(page, "Garden.md");
    const demo = await placeCanvasApp(page, "demo");
    await expect(demo.getByTestId("app-view-webview")).toBeVisible();
    await button("Add").hover();
    await button("Browser").click();
    await page.getByLabel("Web address").fill(new URL(base).host);
    await button("Open").click();
    const web = page.locator('[data-current-canvas] [data-cv-kind="browser"]');
    await expect(web.getByTestId("browser-view-webview")).toBeVisible();
    const guests = [demo, web];
    const ids = () =>
      Promise.all(
        guests.map((widget) =>
          widget
            .locator("webview")
            .evaluate((view) =>
              (view as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
            ),
        ),
      );
    const views = await ids();
    // A guest that reloads or restarts loses this.
    const inGuests = (script: string) =>
      app.evaluate(
        ({ webContents }, { views, script }) =>
          Promise.all(views.map((id) => webContents.fromId(id)?.executeJavaScript(script))),
        { views, script },
      );
    await expect.poll(() => inGuests("document.readyState")).toEqual(["complete", "complete"]);
    await inGuests("window.kept = true");
    const kept = async () => {
      expect(await ids()).toEqual(views);
      expect(await inGuests("window.kept")).toEqual([true, true]);
    };
    const still = async () => {
      await expect(page.locator(".cv-desk[data-cv-moving]")).toHaveCount(0);
      await waitForVisibleAnimations(page);
    };

    await button("Fit to canvas").click();
    // Put both out of line, then follow the web page across Tidy's frames.
    for (const widget of guests) {
      await widget.locator(".cv-grip").focus();
      for (let i = 0; i < 9; i++) await page.keyboard.press("ArrowDown");
    }
    await still();
    const before = await Promise.all(guests.map(placed));
    const places = await web.evaluateHandle((element: HTMLElement) => {
      const seen = new Set<string>();
      const look = () => {
        seen.add(element.style.transform);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
      return seen;
    });
    const seen = () => places.evaluate((set) => set.size);
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "Tidy all widgets" }).click();
    await expect
      .poll(() => web.evaluate((el: HTMLElement) => el.style.transform))
      .not.toBe(`translate(${before[1]!.x}px, ${before[1]!.y}px)`);
    await still();
    expect(await seen()).toBeGreaterThan(3);
    await kept();
    await button("Undo").click();
    await expect.poll(() => Promise.all(guests.map(placed))).toEqual(before);
    await still();
    await kept();
    // The keys do the same, without restarting either.
    await demo.locator(".cv-grip").focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    await expect.poll(() => Promise.all(guests.map(placed))).not.toEqual(before);
    await still();
    await kept();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => Promise.all(guests.map(placed))).toEqual(before);
    await still();
    await kept();
    for (const widget of guests) {
      await widget.locator(".cv-grip").dblclick();
      await expect(widget).toHaveAttribute("data-cv-expanded", "");
      // Turn around before it has finished growing. A plain click would wait for that.
      await widget.getByRole("button", { name: "Restore", exact: true }).dispatchEvent("click");
      await expect(widget).not.toHaveAttribute("data-cv-expanded");
      await still();
    }
    expect(await Promise.all(guests.map(placed))).toEqual(before);
    await kept();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    server.close();
  }
});

test("@canvas-feel Undo with nothing typed in the focused field leaves the note alone", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "Plant garlic.\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    await placeCanvasFile(page, "Garden.md");
    const note = page.getByTestId("markdown-editor");
    const undoFromMenu = () =>
      app.evaluate(({ BrowserWindow, Menu }) => {
        const [window] = BrowserWindow.getAllWindows();
        const edit = Menu.getApplicationMenu()!.items.find((item) => item.label === "Edit")!;
        const undo = edit.submenu!.items.find((item) => item.label === "Undo")!;
        undo.click(undefined, window, window!.webContents);
      });
    await note.getByText("Plant garlic.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Water it.");
    await expect(note).toContainText("Plant garlic. Water it.");

    await page.getByRole("button", { name: "Search", exact: true }).click();
    const search = page.getByPlaceholder("Search this home");
    await expect(search).toBeFocused();
    await page.keyboard.type("a");
    await undoFromMenu();
    await expect(search).toHaveValue("");
    // Nothing of its own is left now. The next undo in the field shows that this one has run.
    await undoFromMenu();
    await page.keyboard.type("b");
    await undoFromMenu();
    await expect(search).toHaveValue("");
    await expect(note).toContainText("Plant garlic. Water it.");
    await page.keyboard.press("Escape");

    await note.getByText("Plant garlic.").click();
    await undoFromMenu();
    await expect(note).not.toContainText("Water it.");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel a tick and a sent message land once, and never again on a canvas switch", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const first = await createCanvas(page);
    const table = await createCanvasList(page, "Packing");
    await widgetMenu(table, "Fields and names");
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Name", { exact: true }).fill("Packed");
    await fields.getByLabel("Type", { exact: true }).selectOption({ label: "Checkbox" });
    await fields.getByRole("button", { name: "Add field", exact: true }).click();
    await expect(fields).toBeHidden({ timeout: 60_000 });
    await createRecord(table, "Tent");
    await page.keyboard.press("Escape");
    const boxes = (await fieldCells(table, "Packed")).getByRole("checkbox");
    await expect(boxes).toHaveCount(1);
    await expect(boxes).toHaveCSS("width", "15px");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const landings = await page.evaluateHandle(() => {
      const seen: string[] = [];
      document.addEventListener("animationstart", (event) => {
        if (event.animationName === "dohc-landed" || event.animationName === "dohc-settle")
          seen.push(event.animationName);
      });
      return seen;
    });
    const seen = () => landings.jsonValue();
    await boxes.click();
    await expect.poll(seen).toEqual(["dohc-landed"]);
    // The class leaves with the motion, so nothing is left to play again.
    await expect(table.locator(".dohc-landed")).toHaveCount(0);
    await boxes.click();
    await expect(boxes).not.toBeChecked();
    await expect(page.locator(".cv-saving")).toBeEmpty();

    const composer = page.locator("[data-current-canvas]").getByTestId("chats-lane-composer");
    await composer.fill("The tent is in the car");
    await composer.press("Enter");
    await expect.poll(seen).toEqual(["dohc-landed", "dohc-settle"]);
    await expect(page.locator(".dohc-settle")).toHaveCount(0);

    await createCanvas(page);
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: first, exact: true })
      .click();
    await expect(boxes).toBeVisible();
    await waitForVisibleAnimations(page);
    expect(await seen()).toEqual(["dohc-landed", "dohc-settle"]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel a dragged tab follows the pointer, scrolls its row and lands where it is dropped", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const row = page.locator(".cv-tabs");
    const tabs = row.locator("[data-cv-tab]");
    const names = () => tabs.locator("span").allTextContents();
    const add = page.getByRole("button", { name: "New canvas", exact: true });
    const hidden = () => row.evaluate((nav) => nav.scrollWidth - nav.clientWidth);
    for (let count = 1; count < 5 || (await hidden()) < 200; count++) {
      await add.click();
      await expect(tabs).toHaveCount(count);
      expect(count).toBeLessThan(40);
    }
    const made = await names();
    const current = page.locator("[data-current-canvas]");
    const open = await current.getAttribute("data-current-canvas");
    await row.evaluate((nav) => nav.scrollTo(0, 0));
    const box = async (at: number) => (await tabs.nth(at).boundingBox())!;
    const middle = async (at: number) => {
      const { x, y, width, height } = await box(at);
      return { x: x + width / 2, y: y + height / 2 };
    };
    const still = () => waitForVisibleAnimations(page);

    // The tab stays under the pointer and its neighbors make room before the drop.
    const from = await middle(0);
    const second = await box(1);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    const to = (await middle(2)).x;
    await page.mouse.move(to, from.y, { steps: 8 });
    await still();
    expect(Math.abs((await middle(0)).x - to)).toBeLessThan(1);
    expect((await box(1)).x).toBeLessThan(second.x);
    await page.mouse.up();
    const moved = [made[1], made[2], made[0], ...made.slice(3)];
    await expect.poll(names).toEqual(moved);
    // Dropping a tab doesn't open its canvas.
    expect(await current.getAttribute("data-current-canvas")).toBe(open);

    // Held at the end, the row scrolls until its last tab, and Escape puts everything back.
    await row.evaluate((nav) => nav.scrollTo(0, 0));
    await still();
    const start = await middle(0);
    const edges = (await row.boundingBox())!;
    const drag = async () => {
      // Focus mode shows only the current tab until the pointer is on it.
      await row.locator("[aria-current]").hover();
      await row.evaluate((nav) => nav.scrollTo(0, 0));
      await still();
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(edges.x + edges.width - 4, start.y, { steps: 8 });
      // Focus mode has 2 px of its own past the last tab.
      await expect
        .poll(() => row.evaluate((nav) => nav.scrollWidth - nav.clientWidth - nav.scrollLeft))
        .toBeLessThan(4);
    };
    await page.getByRole("button", { name: "Focus mode", exact: true }).click();
    const focus = page.locator("[data-cv-focus]");
    await drag();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await names()).toEqual(moved);
    await expect(focus).toHaveCount(1);
    await drag();
    await page.mouse.up();
    await expect.poll(names).toEqual([...moved.slice(1), moved[0]]);
    await expect(focus).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel holding Z shows the whole canvas over a running app, and letting go returns or goes to a widget", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const heard = `<!doctype html><title>Demo</title><main style="height:100vh">Demo</main><script>
      window.moves = 0; addEventListener("pointermove", () => window.moves++);</script>`;
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "# Garden plan\n" },
      { path: "demo/index.html", contents: heard },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    const demo = await placeCanvasApp(page, "demo");
    await expect(demo.getByTestId("app-view-webview")).toBeVisible();
    const canvasName = await page.locator("[data-current-canvas]").getAttribute("aria-label");
    await page.getByRole("button", { name: "Canvas style" }).click();
    await page.getByRole("button", { name: "Dusk" }).click();
    await expect(page.locator("[data-current-canvas]")).toHaveAttribute("data-paper", "Dusk");
    // Work close to the app, with the note out of view.
    const stage = page.locator("[data-current-canvas] .cv-stage");
    await demo.locator(".cv-grip").focus();
    await page.keyboard.press("Shift+Digit2");
    await cameraStill(page);
    const plane = page.locator("[data-current-canvas] .cv-plane");
    const view = () => plane.evaluate((element: HTMLElement) => element.style.transform);
    const saved = await view();
    const box = (await stage.boundingBox())!;
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const moves = () =>
      app.evaluate(async ({ webContents }) => {
        let total = 0;
        for (const contents of webContents.getAllWebContents())
          if (contents.getType() === "webview")
            for (const frame of contents.mainFrame.framesInSubtree)
              total += Number(await frame.executeJavaScript("window.moves ?? 0"));
        return total;
      });
    const nudge = async () => {
      await page.mouse.move(middle.x, middle.y);
      await page.mouse.move(middle.x + 6, middle.y);
      return moves();
    };
    // An app still loading can lose the question, so ask again.
    await expect(async () => expect(await nudge()).toBeGreaterThan(0)).toPass({ timeout: 30_000 });

    await page.keyboard.down("z");
    await expect.poll(view).not.toBe(saved);
    await cameraStill(page);
    await expect(garden).toBeInViewport({ ratio: 1 });
    await expect(demo).toBeInViewport({ ratio: 1 });
    const before = await moves();
    const over = async (x: number, y: number) => {
      await page.mouse.move(x - 12, y);
      await page.mouse.move(x, y, { steps: 4 });
    };
    const shown = (await demo.boundingBox())!;
    await over(shown.x + shown.width / 2, shown.y + shown.height / 2);
    await expect(demo).toHaveCSS("outline-style", "solid");
    expect(await moves()).toBe(before);
    await page.keyboard.press("Escape");
    await expect.poll(view).toBe(saved);
    await page.keyboard.up("z");
    await expect(demo).toHaveCSS("outline-style", "none");

    await page.keyboard.down("z");
    await expect.poll(view).not.toBe(saved);
    await cameraStill(page);
    const note = (await garden.boundingBox())!;
    await over(note.x + note.width / 2, note.y + note.height / 2);
    await expect(garden).toHaveCSS("outline-style", "solid");
    await expect(stage.locator(".cv-peek-label")).toHaveText("Garden");
    await page.keyboard.up("z");
    await cameraStill(page);
    const arrived = (await garden.boundingBox())!;
    expect(Math.abs(arrived.x + arrived.width / 2 - middle.x)).toBeLessThan(2);
    expect(arrived.width).toBeGreaterThan(note.width);
    const back = page.getByRole("button", { name: "Back to " + canvasName, exact: true });
    await expect(back).toHaveCSS("color-scheme", "dark");
    await back.click();
    await expect.poll(view).toBe(saved);
    // The app works again under the pointer.
    await cameraStill(page);
    await expect.poll(nudge).toBeGreaterThan(before);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-feel a running app dropped on a tab is added there once, and stays where it was", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "demo/index.html", contents: "<!doctype html><title>Demo</title>Demo" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const add = page.getByRole("button", { name: "New canvas", exact: true });
    await add.click();
    await add.click();
    const demo = await placeCanvasApp(page, "demo");
    await expect(demo.getByTestId("app-view-webview")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await cameraStill(page);
    const guests = () =>
      app.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((contents) => contents.getType() === "webview")
          .map((contents) => contents.id),
      );
    const running = await guests();
    const home = await placed(demo);
    await page.evaluate(() => {
      const seen = window as unknown as { flights: number };
      seen.flights = 0;
      new MutationObserver((changes) => {
        for (const { addedNodes } of changes)
          for (const node of addedNodes)
            if (node instanceof Element && node.matches(".cv-flight")) seen.flights++;
      }).observe(document.body, { childList: true, subtree: true });
    });
    const flights = () => page.evaluate(() => (window as unknown as { flights: number }).flights);
    const other = page.locator("[data-cv-tab]:not([aria-current])");
    const notice = page.getByTestId("workspace-shell-notice");
    const drop = async () => {
      const grip = (await demo.locator(".cv-grip").boundingBox())!;
      const tab = (await other.boundingBox())!;
      await page.mouse.move(grip.x + 20, grip.y + 12);
      await page.mouse.down();
      await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2, { steps: 12 });
      await expect(other).toHaveAttribute("data-cv-reuse", "");
      await page.mouse.up();
    };
    await drop();
    await expect(notice).toContainText("Added to");
    await expect.poll(flights).toBe(1);
    await expect(page.locator(".cv-flight")).toHaveCount(0);
    expect(await placed(demo)).toEqual(home);
    expect(await guests()).toEqual(running);
    // The canvas has it already, so nothing flies.
    await drop();
    await expect(notice).toContainText("already on");
    await waitForVisibleAnimations(page);
    expect(await flights()).toBe(1);
    expect(await placed(demo)).toEqual(home);
    await other.click();
    await expect(page.locator("[data-current-canvas] .cv-card[data-cv-kind=app]")).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

// Counts what the page asks Web Audio for, from its first context on.
const listenForTones = (page: Page) =>
  page.evaluateHandle(() => {
    const heard = { contexts: [] as AudioContext[], tones: 0 };
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when) {
      heard.tones += 1;
      start.call(this, when);
    };
    window.AudioContext = class extends AudioContext {
      constructor() {
        super();
        heard.contexts.push(this);
      }
    };
    return heard;
  });

test("@canvas-feel sound is off until chosen, rests when idle, and the choice holds in another home", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const other = await createSiblingWorkspaceDir(workspace, "Other");
  const switches = ["--mute-audio"];
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "# Garden plan\n" }]);
    desktop = await launchDesktopApp({ workspace, switches });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const garden = await placeCanvasFile(page, "Garden.md");
    await cameraStill(page);
    const heard = await listenForTones(page);
    const now = () =>
      heard.evaluate(({ contexts, tones }) => ({ tones, states: contexts.map((c) => c.state) }));
    // Says whether the window has focus, whatever else is open on this computer.
    const focus = async (event: "focus" | "blur") => {
      await desktop!.app.evaluate(
        ({ BrowserWindow }, name) => BrowserWindow.getAllWindows()[0]!.emit(name),
        event,
      );
      await expect(page.locator("html[data-window-inactive]")).toHaveCount(
        event === "blur" ? 1 : 0,
      );
    };
    const drag = async () => {
      const grip = (await garden.locator(".cv-grip").boundingBox())!;
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      const from = await placed(garden);
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Held, this keeps the drag from snapping, so only the drop can sound.
      await page.keyboard.down("ControlOrMeta");
      await page.mouse.move(x + 60, y + 40, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up("ControlOrMeta");
      await expect.poll(() => placed(garden)).not.toEqual(from);
    };
    await drag();
    expect(await now()).toEqual({ tones: 0, states: [] });

    const settings = await openCanvasSettings(page);
    const sound = settings.getByRole("checkbox", { name: "Sound", exact: true });
    await expect(sound).not.toBeChecked();
    await focus("focus");
    await sound.check();
    await expect.poll(now).toEqual({ tones: 1, states: ["suspended"] });
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await focus("blur");
    await drag();
    await focus("focus");
    await drag();
    await expect.poll(now).toEqual({ tones: 2, states: ["suspended"] });

    await desktop.close();
    desktop = null;
    const id = "7f0f0f3e-6d0a-4c55-9d3b-2f1f5a0c9b11";
    await seedWorkspaceManifest(other, id);
    await seedWorkspaceRegistry(workspace, [{ workspaceId: id, rootPath: other.rootPath }]);
    desktop = await launchDesktopApp({
      workspace: { ...workspace, rootPath: other.rootPath },
      switches,
    });
    await waitForWorkspaceReady(desktop.page);
    const again = (await openCanvasSettings(desktop.page)).getByRole("checkbox", {
      name: "Sound",
      exact: true,
    });
    await expect(again).toBeChecked();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
