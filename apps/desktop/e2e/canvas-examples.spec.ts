import { expect, test, type Locator } from "@playwright/test";
import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appFrame, runInApp } from "./helpers/appFrame";
import { editCell, fieldCells, fillNewRecordField } from "./helpers/dataCollection";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  placeCanvasTable,
  waitForWorkspaceFile,
  widgetMenu,
} from "./helpers/workspace";

// Start with the folder a reader downloads. Only the desktop review should create the list.
async function tryExample(
  folder: string,
  firstApp: string,
  check: (desktop: LaunchedDesktopApp, title: string) => Promise<void>,
) {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await cp(resolve(desktopRoot, "../../examples", folder), join(workspace.rootPath, folder), {
      recursive: true,
    });
    await waitForWorkspaceFile(page, workspaceId, folder + "/" + firstApp + "/app.publish.json");
    const title = await createCanvas(page);
    await check(desktop, title);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
}

async function openApp({ app, page }: LaunchedDesktopApp, path: string, createsList = true) {
  const widget = await placeCanvasApp(page, path);
  await widgetMenu(widget, "App access");
  const dialog = page.getByTestId("app-publication-dialog");
  if (createsList) await expect(dialog.getByTestId("staged-app-collections")).toBeVisible();
  await dialog.getByRole("button", { name: "Approve and open", exact: true }).click();
  await expect(dialog).toBeHidden();
  const view = widget.getByTestId("app-view-webview");
  await expect(view).toBeVisible();
  return { view, ...appFrame(view, app) };
}

async function enterValue({ app }: LaunchedDesktopApp, view: Locator, value: string) {
  await expect.poll(() => runInApp(app, view, "!!document.querySelector('input')")).toBe(true);
  await runInApp(
    app,
    view,
    `{
    const field = document.querySelector("input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }`,
  );
}

test("@canvas-examples the reading shelf and the Books table edit one bookmark", async () => {
  await tryExample("my-corner", "shelf", async (desktop) => {
    const shelf = await openApp(desktop, "my-corner/shelf");
    await expect.poll(() => shelf.text(".bookmark strong")).toBe("84");
    const books = await placeCanvasTable(desktop.page, "Books", "Reading list");
    const pages = await fieldCells(books, "Page");
    await shelf.click(".bookmark");
    await enterValue(desktop, shelf.view, "96");
    await shelf.click("button[type=submit]");
    const cell = pages.filter({ hasText: /^96$/ });
    await expect(cell).toBeVisible();
    await editCell(books, cell, "112");
    await expect.poll(() => shelf.text(".bookmark strong")).toBe("112");
    await placeCanvasFile(desktop.page, "my-corner/Last boat home.md");
  });
});

test("@canvas-examples a fair sale appears in the original shop", async () => {
  await tryExample("little-shop", "counter", async (desktop, shop) => {
    const { app, page } = desktop;
    const shelf = await openApp(desktop, "little-shop/counter");
    await expect.poll(() => shelf.text(".count")).toContain("8 prints left");
    const sales = await placeCanvasTable(page, "Sales", "Little Shop");
    await createCanvas(page);
    const fair = await placeCanvasApp(page, "little-shop/counter");
    const counter = appFrame(fair.getByTestId("app-view-webview"), app);
    const last = 'button[aria-label="Sell one · Last Ferry"]';
    await expect.poll(() => counter.text(last)).toBe("Sell one");
    await counter.click(last);
    await expect.poll(() => counter.text(".receipt")).toContain("Sold Last Ferry");
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: shop, exact: true })
      .click();
    await expect.poll(() => shelf.text(".count")).toContain("7 prints left");
    await expect(await fieldCells(sales, "Status")).toHaveText(["Sold"]);
  });
});

test("@canvas-examples the invitation reserves an open seat beside the host's plan", async () => {
  await tryExample("family-supper", "host", async (desktop) => {
    const host = await openApp(desktop, "family-supper/host");
    await expect.poll(() => host.text('[aria-label="Seat 2, Open"]')).toBe("2");
    const list = await placeCanvasTable(desktop.page, "Guest list", "Supper guests");
    const guest = await openApp(desktop, "family-supper/guest", false);
    const plate = '[aria-label="Seat 2, Open"]';
    await expect.poll(() => guest.text(plate)).toBe("2");
    await guest.click(plate);
    await enterValue(desktop, guest.view, "Alex");
    await expect.poll(() => guest.text("button.primary")).toBe("Save me seat 2");
    await guest.click("button.primary");
    await expect.poll(() => guest.text(".receipt h2")).toBe("Seat 2 is yours!");
    await expect.poll(() => host.text('[aria-label="Seat 2, Alex"]')).toBe("Alex");
    await expect((await fieldCells(list, "Guest")).filter({ hasText: "Alex" })).toHaveCount(1);
  });
});

test("@canvas-examples changing a route keeps both bookings and can be undone", async () => {
  await tryExample("wayfarer", "app", async (desktop) => {
    const trip = await openApp(desktop, "wayfarer/app");
    const firstDay = 'nav[aria-label="Trip days"] button:first-child';
    await expect.poll(() => trip.text(firstDay)).toContain("Higashiyama");
    await trip.click(firstDay);
    const departure = () => trip.text(".timeline .visit:first-child time");
    await expect.poll(departure).toBe("09:00");
    await trip.click(".tools .rain + button");
    await expect.poll(() => trip.text(".comparison")).toContain("15 min late");
    await trip.click(".replan");
    await expect.poll(() => trip.text(".comparison")).toContain("2 booked times kept");
    await trip.click(".compare-actions .primary");
    await expect.poll(() => trip.text(".undo:enabled")).toContain("Undo");
    await expect.poll(departure).toBe("10:00");
    await trip.click(".undo");
    await expect.poll(departure).toBe("09:00");
  });
});

test("@canvas-examples a private follow-up stays off the ballot when a plan changes", async () => {
  await tryExample("shortlist", "host", async (desktop) => {
    const { page } = desktop;
    const host = await openApp(desktop, "shortlist/host");
    await expect.poll(() => host.text("button.primary")).toBe("Open ballot");
    const list = await placeCanvasTable(page, "Decisions", "Shortlist plans");
    const plan = (await fieldCells(list, "Plan")).filter({ hasText: "A rainy day in Kyoto" });
    await plan.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Add to canvas", exact: true }).click();
    const decision = page.getByTestId("canvas-record");
    const stage = decision.getByRole("group", { name: "Stage", exact: true });
    await expect(stage).toContainText("Draft");
    await fillNewRecordField(decision, "Private follow-up", "Pack the birthday present");
    await expect.poll(() => host.text("body")).toContain("Pack the birthday present");
    await host.click("button.primary");
    await expect(stage).toContainText("Open");
    const guest = await openApp(desktop, "shortlist/guest", false);
    await expect.poll(() => guest.text("body")).toContain("Nishiki Market");
    expect(await guest.text("body")).not.toContain("Pack the birthday present");
  });
});

test("@canvas-examples another canvas recovers the on-time rehearsal and its crew note", async () => {
  await tryExample("rehearsal", "app", async (desktop) => {
    const show = await openApp(desktop, "rehearsal/app");
    await expect.poll(() => show.text(".jump")).toContain("Jump to decision");
    await show.click(".jump");
    await show.click('[aria-label="Wait it out"]');
    await expect.poll(() => show.text(".summary strong")).toContain("19:55 · 10 min over");
    await show.click(".direction > .secondary");
    await show.click('[aria-label="Bring forward Shadow ballet"]');
    await expect.poll(() => show.text(".comparison strong")).toBe("10 min shorter");
    await show.click(".controls > .secondary");
    const note = "Have the paper boats ready before the story.";
    // The first input on this desk is the playhead. Only edit the open take note.
    await show.fill('dialog[open] input[type="text"]', note);
    await show.click("dialog[open] .primary");
    await expect.poll(() => show.text(".controls > .secondary")).toBe("Kept #1");

    await createCanvas(desktop.page);
    const widget = await placeCanvasApp(desktop.page, "rehearsal/app");
    const view = widget.getByTestId("app-view-webview");
    const crew = appFrame(view, desktop.app);
    await expect.poll(() => crew.text(".summary strong")).toBe("Finish 19:45 · On time");
    await expect.poll(() => crew.text(".controls > .secondary")).toBe("Kept #1");
    await crew.click("header .secondary");
    const saved = 'dialog[open] [aria-label="Open take 1"]';
    await expect.poll(() => crew.text(saved)).toBe("Open");
    await crew.click(saved);
    await expect.poll(() => crew.text(".summary strong")).toBe("Finish 19:45 · On time");
    await crew.click(".controls > .quiet");
    const sheet = await runInApp(
      desktop.app,
      view,
      `document.querySelector('dialog[open] textarea[aria-label="Cue sheet"]').value`,
    );
    expect(sheet).toContain(note);
    expect(sheet).toContain("18:57–19:07  Bring forward · Shadow ballet");
    expect(sheet).toContain("19:11–19:19  Resume · Keeper’s tale");
  });
});

test("@canvas-examples a friend adds their own passage to a pocket book without the original archive", async () => {
  await tryExample("second-look", "app", async (desktop) => {
    const press = await openApp(desktop, "second-look/app", false);
    const paste = async (text: string) => {
      await press.click("#pasteButton");
      await press.fill("#paste", text);
      await press.click("#make");
    };
    const edition = async () => {
      await press.click("#finish");
      return String(
        await runInApp(desktop.app, press.view, 'document.querySelector("#output").value'),
      );
    };
    await expect.poll(() => press.text("#example .stack svg:last-child")).toContain("Crossings");
    await paste(
      "## 2025-02-04\nA lantern came back over the hill.\nPrivate address.\n## 2024-11-18\nWe lit a lantern.",
    );
    await press.click('#cuts button[aria-label*="lantern"]');
    const first = await edition();
    expect(first).toContain("We lit a lantern.");
    expect(first).toContain("A lantern came back over the hill.");
    expect(first).not.toContain("Private address");

    await press.click("#edit");
    await press.click("#new");
    await paste(first);
    await expect.poll(() => press.text("#origin")).toContain("Reopened edition");
    await press.click("#add");
    await paste("# 2026-01-03\nI could see it from the boat.\nKeep this line private.");
    await press.click("#swap");
    await press.click("#results button");
    const reply = await edition();
    expect(reply).toContain(first.trim());
    expect(reply).toContain("## 03 · 2026-01-03");
    expect(reply).toContain("I could see it from the boat.");
    expect(reply).not.toContain("Keep this line private");
  });
});

test("@canvas-examples a third hand unlocks a screening and stepping back reopens it", async () => {
  await tryExample("when-we-can", "host", async (desktop) => {
    const host = await openApp(desktop, "when-we-can/host");
    await expect.poll(() => host.text(".actions .primary:enabled")).toBe("Open invitation");
    await host.click(".practice");
    await expect.poll(() => host.text(".flow")).toContain("Bo could switch to Hang a sheet");
    await host.click(".ideas button");
    await expect.poll(() => host.text(".flow")).toContain("Kai switches to Make popcorn");
    await host.click(".back");
    await expect.poll(() => host.text(".actions .primary:enabled")).toBe("Open invitation");
    await host.click(".actions .primary");
    await expect.poll(() => host.text(".row h2")).toBe("3 more hands");
    const guest = await openApp(desktop, "when-we-can/guest", false);
    async function offer(name: string, jobs: number[]) {
      await expect.poll(() => guest.text(".response:enabled legend")).toBe("What could you do?");
      for (const job of jobs) await guest.click(`.choice:nth-child(${job}) input`);
      await runInApp(
        desktop.app,
        guest.view,
        `{
          const field = document.querySelector(".name input");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(name)});
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }`,
      );
      await expect.poll(() => guest.text(".primary:enabled")).toBe("Count me in if we can");
      await guest.click(".primary");
      await expect.poll(() => guest.text(".local .quiet:enabled")).toBe("Pass the device");
    }
    await offer("Bo", [1, 2]);
    await guest.click(".local .quiet");
    await offer("Kai", [2, 3]);
    await guest.click(".local .quiet");
    await host.click(".bar button");
    await expect.poll(() => host.text(".flow")).toContain("Every job would fit.");
    expect(await host.text(".flow")).toContain("Bo could switch to Hang a sheet");
    expect(await host.text(".flow")).toContain("Kai could switch to Make popcorn");

    await offer("Jo", [1]);
    await host.click(".bar button");
    await expect.poll(() => host.text(".confirm:enabled")).toBe("Confirm these jobs");
    await runInApp(desktop.app, host.view, 'document.querySelector(".confirm").focus()');
    // Jo changes jobs. Coverage stays full but all three people move.
    await guest.click(".receipt .primary");
    await guest.click(".choice:nth-child(3) input");
    await guest.click(".choice:nth-child(1) input");
    await guest.click(".response .primary");
    await expect.poll(() => guest.text(".receipt li")).toBe("Make popcorn");
    await host.click(".bar button");
    await expect.poll(() => host.text(".review")).toBe("Review new match");
    expect(await host.text(".confirm")).toBeNull();
    await host.click(".review");
    await expect.poll(() => host.text(".confirm:enabled")).toBe("Confirm these jobs");
    await host.click(".confirm");
    await expect.poll(() => host.text(".row h2")).toBe("It’s on!");
    await guest.click(".refresh");
    await expect.poll(() => guest.text(".receipt h2")).toBe("Make popcorn");
    expect(await guest.text("body")).not.toContain("Kai");
    await guest.click(".receipt .quiet");
    await expect.poll(() => guest.text(".status strong")).toBe("One more hand");
    await host.click(".bar button");
    await expect.poll(() => host.text(".notice")).toContain("All assignments are on hold");
  });
});

test("@canvas-examples a hand-drawn card turns over on another canvas and keeps its undo", async () => {
  await tryExample("flip", "app", async (desktop) => {
    const { app, page } = desktop;
    const first = await openApp(desktop, "flip/app");
    await expect.poll(() => first.text(".viewer h1")).toBe("Miso’s bowl");
    await first.click('button[aria-label="New card"]');
    await enterValue(desktop, first.view, "A tiny sail");
    const draw = async (keys: string[]) => {
      for (const key of keys) {
        await runInApp(
          app,
          first.view,
          `{
            const pad = document.querySelector(".pad");
            pad.focus();
            pad.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, shiftKey: true, bubbles: true }));
          }`,
        );
      }
    };
    await draw([" ", "ArrowUp", "ArrowUp", "ArrowRight", "ArrowDown", " "]);
    await expect.poll(() => first.text('button[aria-label="Undo drawing"]:enabled')).not.toBeNull();
    await first.click(".sides button:nth-child(2)");
    await expect.poll(() => first.text('button[aria-label="Copy front"]:enabled')).not.toBeNull();
    await first.click('button[aria-label="Copy front"]');
    await draw([" ", "ArrowLeft", "ArrowLeft", "ArrowRight", "ArrowRight", "ArrowRight", " "]);
    await first.click("header .primary");
    await expect.poll(() => first.text(".viewer h1")).toBe("A tiny sail");
    await first.click('button.leaf[data-side="front"]');
    await expect.poll(() => first.text(".marked")).toContain("Marked");
    await createCanvas(page);
    const other = await placeCanvasApp(page, "flip/app");
    const view = other.getByTestId("app-view-webview");
    const second = appFrame(view, app);
    await expect.poll(() => second.text(".viewer h1")).toBe("A tiny sail");
    await expect
      .poll(() =>
        runInApp(
          app,
          view,
          `document.querySelectorAll('[data-side="back"] .reverse .drawing path').length`,
        ),
      )
      .toBe(2);
    await second.click('button[aria-label="Undo mark"]');
    await expect.poll(() => second.text('[data-side="front"] .caption')).toBe("Front");
    await expect.poll(() => second.text(".turn")).toBe("Tap to flip");
  });
});
