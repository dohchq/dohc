import { test, expect, type Browser, type Page, type TestInfo } from "@playwright/test";
import {
  canvasFolder,
  inkPath,
  marker,
  newCanvas,
  type Card,
} from "@dohc/workspace-contracts/canvas";
import { AMOUNT, DATASET, ITEM, openTripBudget, TABLE } from "./tripBudget";
import { openWorkspaceFixture } from "./workspaceFixture";

// Ana opens their home in a browser with no dohc app: the canvas, its page, its list and its Room, at laptop
// width, while their desktop writes to the same workspace. Real viewer, share-web, relay and list host.
const workspaceId = "home-ana",
  TRIP = "11111111-1111-4111-8111-111111111111",
  WORK = "22222222-2222-4222-8222-222222222222",
  ROOM = "wire-trip-room";
const refs = {
  plan: "a".repeat(43),
  budget: "b".repeat(43),
  app: "c".repeat(43),
  packing: "d".repeat(43),
};
const card = (index: number, reference: string, bounds: Card["bounds"], extra: object = {}) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  reference,
  z: index,
  bounds,
  ...extra,
});
const PLAN =
  "# Lisbon\n\nLand at 10:40, then the metro to Baixa.\n\n- [x] Book the hotel\n- [ ] Buy train tickets";

/** Ana's home with two canvases, and what a test needs to use it. */
async function openHome(browser: Browser, testInfo: TestInfo) {
  let budget: Awaited<ReturnType<typeof openTripBudget>>;
  const fixture = await openWorkspaceFixture(browser, workspaceId, async (storage, directory) => {
    budget = await openTripBudget(storage, directory, workspaceId);
    return budget.host;
  });
  const { owner, append, write, message } = fixture;
  await owner(`/sync/workspaces/${workspaceId}/name`, {
    method: "PUT",
    body: JSON.stringify({ name: "Ana's home" }),
  });
  await append([
    {
      opKind: "chat.channel.create",
      payload: {
        channelId: ROOM,
        name: "Trip",
        slug: "trip-room",
        kind: "channel",
        createdAtMs: 2,
        wireId: ROOM,
        type: "chat",
        purpose: "",
        folderPath: canvasFolder(TRIP),
      },
    },
    {
      opKind: "chat.thread.create",
      payload: {
        threadId: `thread-${ROOM}`,
        title: "",
        createdAtMs: 3,
        channelSlug: "trip-room",
        channelWireId: ROOM,
        lane: "chat",
      },
    },
    message(ROOM, "room-1", "Hotel is booked."),
  ]);
  await write("trip/Lisbon plan.md", PLAN);
  await write("notes/Packing/collection.yaml", "name: Packing\n");
  await write("notes/Packing/Shoes.md", "# Shoes\n\nWalking shoes.");
  await write("apps/map/index.html", "<!doctype html><title>Map</title>");
  await write(inkPath(canvasFolder(TRIP)), "{}");
  const layout = (cards: object[]) =>
    JSON.stringify({ ...newCanvas("Lisbon trip", TRIP), roomId: ROOM, cards });
  const cards = [
    card(1, "room", { x: 0, y: 0, width: 434, height: 610 }),
    card(2, refs.plan, { x: 470, y: 0, width: 460, height: 340 }),
    card(
      3,
      refs.budget,
      { x: 470, y: 370, width: 560, height: 300 },
      {
        view: { kind: "table", sort: { fieldId: AMOUNT, direction: "desc" } },
      },
    ),
    card(
      4,
      "browser",
      { x: 960, y: 0, width: 300, height: 160 },
      {
        browser: { url: "https://trains.example/times", title: "Train times" },
      },
    ),
    card(5, refs.app, { x: 960, y: 180, width: 300, height: 160 }),
    card(6, refs.packing, { x: 1290, y: 0, width: 300, height: 160 }),
    card(7, "from-the-future", { x: 1290, y: 180, width: 300, height: 160 }),
  ];
  await write(marker(TRIP), layout(cards));
  await write(marker(WORK), JSON.stringify(newCanvas("Work", WORK)));
  const file = (kind: string, path: string) => ({
    kind,
    versionId: "main",
    objectId: `object-${path}`,
  });
  await owner(`/sync/${workspaceId}/log`, {
    method: "POST",
    body: JSON.stringify({
      originId: "owner-references",
      ops: [],
      workReferences: [
        [refs.plan, file("file", "trip/Lisbon plan.md")],
        [refs.budget, { kind: "transactionalCollection", datasetId: DATASET, tableId: TABLE }],
        [refs.app, file("app", "apps/map/index.html")],
        [refs.packing, file("documentCollection", "notes/Packing/collection.yaml")],
      ].map(([reference, target]) => ({ reference, target, createdAtMs: 1 })),
    }),
  });
  const shoot = async (page: Page, name: string) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({
        path: testInfo.outputPath(`${name}-${colorScheme}.png`),
        animations: "disabled",
      });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  return { ...fixture, budget: budget!, layout, cards, shoot };
}

test("an owner opens their canvas in a browser and works on it at laptop width", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, failures, write, newPage, signIn, budget, layout, cards, shoot } = home;
  try {
    const page = await newPage();
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=`);
    await signIn(page, "ana@example.test");
    await expect(page.locator(".cv-bar h1")).toHaveText("Lisbon trip");
    await expect(page).toHaveURL(`${viewer}/s/workspace/owner/${workspaceId}?canvas=${TRIP}`);
    const plan = page.getByRole("region", { name: "Lisbon plan" }),
      list = page.locator('section.cv-card[aria-label="Trip budget"]'),
      room = page.locator('section.cv-card[aria-label="Room"]');
    await expect(plan.getByText("Land at 10:40, then the metro to Baixa.")).toBeVisible();
    await expect(room.getByText("Hotel is booked.")).toBeVisible();
    // The widget's saved sort puts the largest amount first.
    await expect(list.getByRole("row").nth(1)).toContainText("Flights");
    await expect(page.getByText("This canvas has a drawing.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open page" })).toHaveAttribute(
      "href",
      "https://trains.example/times",
    );
    await expect(page.getByText("Open this app in the dohc app.")).toBeVisible();
    await expect(page.getByText("This widget needs a newer dohc.")).toBeVisible();
    await shoot(page, "canvas-laptop");

    // Work on it: a post, a record, and the desktop's own change to the page.
    await room.getByRole("textbox", { name: "Message" }).fill("I'll buy the train tickets.");
    await room.getByRole("button", { name: "Send", exact: true }).click();
    await expect(room.getByText("I'll buy the train tickets.")).toBeVisible();
    await list.getByRole("button", { name: "Edit Amount: 960" }).click();
    await list.getByRole("textbox", { name: "Amount, Hotel" }).fill("1010");
    await page.keyboard.press("Enter");
    await expect(list.getByRole("button", { name: "Edit Amount: 1010" })).toBeVisible();
    expect(
      (await budget.ownerRows()).find((row) => row.values[ITEM] === "Hotel")?.values[AMOUNT],
    ).toBe(1010);
    await write("trip/Lisbon plan.md", PLAN.replace("10:40", "11:15"));
    await expect(plan.getByText("Land at 11:15, then the metro to Baixa.")).toBeVisible();

    // Zooming with the wheel, panning with the pointer, and Fit.
    const world = page.locator(".cv-world"),
      place = () => world.evaluate((node) => getComputedStyle(node).transform);
    const fitted = await place();
    await page.mouse.move(1240, 660);
    await page.mouse.wheel(0, -120);
    await expect.poll(place).not.toBe(fitted);
    const zoomed = await place();
    await page.mouse.down();
    await page.mouse.move(1140, 600, { steps: 4 });
    await page.mouse.up();
    expect(await place()).not.toBe(zoomed);
    await page.getByRole("button", { name: /^Fit/ }).click();
    await expect.poll(place).toBe(fitted);

    // Clicking into a widget larger than the view leaves the canvas where it is.
    const box = room.getByRole("textbox", { name: "Message" });
    await page.getByRole("button", { name: "Open Room" }).focus();
    await page.keyboard.press("Shift+Digit2");
    await expect.poll(place).not.toBe(fitted);
    const alone = await place(),
      { x, y } = (await room.boundingBox())!;
    await page.mouse.move(x - 40, (await box.boundingBox())!.y);
    await page.mouse.wheel(0, -120);
    await expect.poll(place).not.toBe(alone);
    expect((await room.boundingBox())!.y).toBeLessThan(y);
    const close = await place();
    await box.click();
    await expect(box).toBeFocused();
    expect(await place()).toBe(close);
    // Reaching the same box by keyboard brings it into view.
    await box.blur();
    await page.mouse.move(x - 40, 60);
    await page.mouse.wheel(0, -240);
    await expect.poll(async () => (await box.boundingBox())!.y).toBeGreaterThan(800);
    await page.keyboard.press("Shift");
    await box.focus();
    await expect
      .poll(async () => {
        const { y: top, height } = (await box.boundingBox())!;
        return top > 0 && top + height < 760;
      })
      .toBe(true);
    await page.getByRole("button", { name: /^Fit/ }).click();
    await expect.poll(place).toBe(fitted);

    // A page opens to fill the view, and Escape puts it back.
    await page.getByRole("button", { name: "Open Lisbon plan" }).click();
    await expect.poll(async () => (await plan.boundingBox())!.width).toBeGreaterThan(1000);
    await shoot(page, "canvas-laptop-page");
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await plan.boundingBox())!.width).toBeLessThan(600);
    expect(await place()).toBe(fitted);

    // Another canvas and back, with the desktop moving a widget meanwhile.
    await page.getByRole("button", { name: "Work", exact: true }).click();
    await expect(page.getByText("This canvas has no widgets yet.")).toBeVisible();
    await write(marker(TRIP), layout(cards.filter(({ id }) => !id.endsWith("7"))));
    await page.goBack();
    await expect(page.locator(".cv-bar h1")).toHaveText("Lisbon trip");
    await expect(page.getByText("This widget needs a newer dohc.")).toHaveCount(0);

    // What can't open here opens in the home's files, at its folder.
    await page.getByRole("link", { name: "Open in Files" }).click();
    await expect(page.getByText("Walking shoes.")).toBeVisible();
    await page.getByRole("link", { name: "Canvas", exact: true }).click();
    await expect(page.locator(".cv-bar h1")).toHaveText("Lisbon trip");

    // What has loaded stays while the connection is gone.
    await expect(plan.getByText("Land at 11:15")).toBeVisible();
    await page.context().setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("May be out of date")).toBeVisible();
    await expect(plan.getByText("Land at 11:15")).toBeVisible();
    await page.context().setOffline(false);
    await expect(page.getByText("May be out of date")).toHaveCount(0);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(page.getByText("Land at 11:15")).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});

test("lost create answers are found after the rules change on retry and discard", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  try {
    const page = await home.newPage();
    await page.goto(`${home.viewer}/s/workspace/owner/${workspaceId}?canvas=${TRIP}`);
    await home.signIn(page, "ana@example.test");
    const list = page.locator('section.cv-card[aria-label="Trip budget"]');
    const path = "**/api/named/collections";
    await page.route(path, async (route) => {
      if (route.request().postDataJSON().operation !== "collectionCreate") return route.continue();
      const response = await route.fetch();
      expect((await response.json()).result.saved.id).toBeTruthy();
      await route.abort();
    });
    for (const name of ["Ferry", "Taxi"]) {
      await list.getByRole("button", { name: "New record" }).click();
      const form = list.locator(".named-create-form");
      await form.getByLabel("Item").fill(name);
      await form.getByLabel("Amount").fill("44");
      await form.getByRole("button", { name: "Save record" }).click();
      await expect(list.locator(".named-kept").filter({ hasText: name })).toContainText(
        "dohc could not confirm this change.",
      );
    }
    await page.unroute(path);
    const rules = await home.budget.changeRules();
    for (const [name, action] of [
      ["Ferry", "Try again"],
      ["Taxi", "Discard"],
    ] as const) {
      const change = list.locator(".named-kept").filter({ hasText: name });
      await change.getByRole("button", { name: action }).click();
      if (action === "Discard")
        await page.getByRole("dialog").getByRole("button", { name: "Discard" }).click();
      await expect(change).toContainText(
        "This record had already saved. Removing this copy doesn't delete it.",
      );
      await change.getByRole("button", { name: "OK" }).click();
      await expect(change).toHaveCount(0);
      expect(
        (await home.budget.ownerRows(rules)).filter((row) => row.values[ITEM] === name),
      ).toHaveLength(1);
    }
  } finally {
    await home.close();
  }
});

test("a list change the server hasn't confirmed stays while the page is open, and never goes to another account", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, failures, newPage, signIn, budget, shoot } = home;
  const amounts = async (item: string) =>
    (await budget.ownerRows())
      .filter((row) => row.values[ITEM] === item)
      .map((row) => row.values[AMOUNT]);
  try {
    const page = await newPage();
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=${TRIP}`);
    await signIn(page, "ana@example.test");
    const list = page.locator('section.cv-card[aria-label="Trip budget"]'),
      kept = page.getByRole("group", { name: "Unsent list changes" }),
      question = page.getByRole("dialog"),
      go = (name: string) => page.locator(".cv-tabs").getByRole("button", { name }).click();
    await expect(list.getByRole("button", { name: "Edit Amount: 960" })).toBeVisible();

    // The server saves a new record, and its answer never arrives.
    const collections = "**/api/named/collections";
    await page.route(collections, async (route) => {
      if (!route.request().postData()!.includes("collectionCreate")) return route.continue();
      await route.fetch();
      await route.abort();
      await page.unroute(collections);
    });
    await list.getByRole("button", { name: "New record" }).click();
    const form = list.locator(".named-create-form");
    await form.getByLabel("Item").fill("Ferry");
    await form.getByLabel("Amount").fill("44");
    await form.getByRole("button", { name: "Save record" }).click();
    await expect(list.getByText("dohc could not confirm this change.")).toBeVisible();
    await shoot(page, "kept-record-in-list");
    await go("Work");
    await expect(kept).toContainText("Ferry");
    await shoot(page, "kept-record-beside-canvas");
    await page.setViewportSize({ width: 390, height: 780 });
    await shoot(page, "kept-record-phone");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await kept.getByRole("button", { name: "Try again" }).click();
    await expect(kept).toHaveCount(0);
    expect(await amounts("Ferry")).toEqual([44]);

    // An edit that never reaches the server. Leaving asks first, and so does the browser on a reload.
    await go("Lisbon trip");
    await page.route(collections, (route) =>
      /collection(Edit|Create)/.test(route.request().postData()!)
        ? route.abort()
        : route.continue(),
    );
    await list.getByRole("button", { name: "Edit Amount: 960" }).click();
    await list.getByRole("textbox", { name: "Amount, Hotel" }).fill("1010");
    await page.keyboard.press("Enter");
    await expect(list.getByText("dohc could not confirm this change.")).toBeVisible();
    await shoot(page, "kept-edit-in-list");
    await page.getByRole("link", { name: "Files", exact: true }).click();
    await expect(question).toContainText("Leaving this page loses it.");
    await shoot(page, "leave-question");
    await question.getByRole("button", { name: "Cancel" }).click();
    const warned = page.waitForEvent("dialog");
    void page.reload().catch(() => {});
    const warning = await warned;
    expect(warning.type()).toBe("beforeunload");
    await warning.dismiss();
    await expect(list.getByText("1010")).toBeVisible();

    // However many wait, a phone can reach each one and still open their list.
    for (const item of ["Tram", "Museum", "Dinner", "Taxi"]) {
      await list.getByRole("button", { name: "New record" }).click();
      await form.getByLabel("Item").fill(item);
      await form.getByRole("button", { name: "Save record" }).click();
      await expect(form).toHaveCount(0);
    }
    await page.setViewportSize({ width: 390, height: 780 });
    await expect(kept.getByRole("button", { name: "Discard" })).toHaveCount(5);
    await shoot(page, "kept-many-phone");
    await page.getByRole("button", { name: "Open Trip budget" }).click({ timeout: 5_000 });
    await expect(kept).toHaveCount(0);
    await page.goBack();
    for (let left = 4; left > 0; left -= 1) {
      await kept.getByRole("button", { name: "Discard" }).last().click();
      await question.getByRole("button", { name: "Discard" }).click();
      await expect(kept.getByRole("button", { name: "Discard" })).toHaveCount(left);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(list.getByText("1010")).toBeVisible();

    // The last canvas goes away elsewhere. Its page stays while it holds the edit.
    const canvases = "**/api/named/canvases";
    await page.route(canvases, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), canvases: [], canvas: null },
      });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(kept).toContainText("1010");
    await expect(page).toHaveURL(/canvas=/);
    await shoot(page, "kept-edit-no-canvas");
    await page.unroute(canvases);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(list.getByText("1010")).toBeVisible();

    // Signing out says what this tab holds. Another account signs in from a second tab instead.
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(question).toContainText("Signing out deletes this tab's copy.");
    await shoot(page, "sign-out-question");
    // From the yes until the server answers, a press on a cell does nothing. After that, the same press edits it.
    const cell = list.getByLabel("Edit Amount: 2560"),
      editor = list.locator(".named-cell-editor");
    await question.getByRole("button", { name: "Cancel" }).click();
    // The mouse presses whatever is there, where a locator would wait for the page to unlock.
    const press = async () => {
      await cell.scrollIntoViewIfNeeded();
      const { x, y, width, height } = (await cell.boundingBox())!;
      await page.mouse.click(x + width / 2, y + height / 2);
    };
    await page.getByRole("button", { name: "Sign out" }).click();
    const session = "**/api/account/session";
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(session, async (route) => {
      await held;
      await route.abort();
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await question.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Signing out…")).toBeVisible();
    await press();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
    await expect(editor).toHaveCount(0);
    answer();
    await expect(page.getByText("dohc could not sign you out.")).toBeVisible();
    await page.unroute(session);
    await kept.getByRole("button", { name: "Try again" }).click();
    await expect(list.getByText("1010")).toBeVisible();
    await press();
    await expect(editor).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await page.getByRole("button", { name: "Sign out" }).click();
    await question.getByRole("button", { name: "Cancel" }).click();
    const other = await page.context().newPage();
    await other.goto(`${viewer}/workspaces`);
    await other.getByRole("button", { name: "Sign out" }).click();
    await signIn(other, "sam@example.test");
    await expect(other.getByRole("button", { name: "Sign out" })).toBeVisible();
    await page.unroute(collections);
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("This browser is now signed in as")).toBeVisible();
    await expect(page.getByText("1010")).toHaveCount(0);
    await shoot(page, "other-account");
    expect(await amounts("Hotel")).toEqual([960]);
    expect(
      await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage })),
    ).not.toContain("1010");
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});

test("notices sit at the window's corner on a canvas, and beside the side panel in Files", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, newPage, signIn, shoot } = home;
  const owner = `${viewer}/s/workspace/owner/${workspaceId}`;
  try {
    const page = await newPage();
    const wide = { width: 1280, height: 800 },
      phone = { width: 390, height: 780 };
    const notice = page.locator(".toast-slot .edit-notice");
    /** How far the notice is from the window's right and bottom edges. */
    const gaps = async (size: typeof wide) => {
      const { x, y, width, height } = (await notice.boundingBox())!;
      return [Math.round(size.width - x - width), Math.round(size.height - y - height)];
    };
    await page.goto(`${owner}?canvas=${TRIP}`);
    await signIn(page, "ana@example.test");
    const live = "**/api/live/owner-open";
    await page.route(live, (route) =>
      route.fulfill({ status: 409, json: { ok: false, code: "live_paused_by_owner" } }),
    );
    const plan = page.getByRole("region", { name: "Lisbon plan" });
    await expect(plan.getByText("Land at 10:40")).toBeVisible();
    await page.getByRole("button", { name: "Edit Lisbon plan" }).click();
    await expect(notice).toContainText("Lisbon plan");
    await shoot(page, "notice-canvas-wide");
    expect.soft(await gaps(wide)).toEqual([16, 16]);
    await page.setViewportSize(phone);
    await shoot(page, "notice-canvas-phone");
    expect.soft(await gaps(phone)).toEqual([8, 8]);

    await page.unroute(live);
    await page.setViewportSize(wide);
    await page.goto(`${owner}?file=${encodeURIComponent("trip/Gone.md")}`);
    await expect(notice).toContainText("dohc could not find");
    await shoot(page, "notice-files-wide");
    expect.soft(await gaps(wide)).toEqual([360, 16]);
    // The files, the page and the side panel share the window's full height.
    const files = page.locator("#workspace-files"),
      content = page.locator(".workspace-page > .page");
    const left = (await files.boundingBox())!,
      middle = (await content.boundingBox())!;
    expect.soft(middle.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect.soft([left.y, left.height, middle.y, middle.height]).toEqual([0, 800, 0, 800]);
    await page.setViewportSize(phone);
    await shoot(page, "notice-files-phone");
    expect.soft((await gaps(phone))[0]).toBe(8);
    expect.soft((await gaps(phone))[1]).toBeGreaterThanOrEqual(56);
    expect.soft((await page.getByRole("tablist").last().boundingBox())!.y).toBeGreaterThan(700);
  } finally {
    await home.close();
  }
});

// Only a built viewer loads the canvas with its stylesheet, so no unit test sees this one fail.
test("a canvas whose stylesheet didn't download opens after Reload", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, failures, newPage, signIn, shoot } = home;
  try {
    const page = await newPage();
    const stylesheet = /\/s\/assets\/OwnerCanvas-[^/]+\.css$/;
    await page.route(stylesheet, (route) => route.abort());
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=${TRIP}`);
    await signIn(page, "ana@example.test");
    await expect(page.getByRole("alert")).toContainText("dohc could not open this canvas.");
    await shoot(page, "canvas-not-downloaded");
    await page.unroute(stylesheet);
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.locator(".cv-bar h1")).toHaveText("Lisbon trip");
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});
