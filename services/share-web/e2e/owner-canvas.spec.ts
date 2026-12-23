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

// Ana opens their home in a browser with no dohc app: the canvas, its page, its list and its Room, at laptop and
// phone widths, while their desktop writes to the same workspace. Real viewer, share-web, relay and list host.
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

test("an owner opens their canvas in a browser and works on it at phone width", async ({
  browser,
}, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, failures, append, message, newPage, signIn, shoot } = home;
  // Enough to scroll, so the newest has to be brought into view.
  await append([
    ...Array.from({ length: 12 }, (_, index) =>
      message(ROOM, `more-${index}`, `Idea ${index + 1}`),
    ),
    message(ROOM, "tickets", "I'll buy the train tickets."),
  ]);
  try {
    const page = await newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=`);
    await signIn(page, "ana@example.test");
    const room = page.locator('section.cv-card[aria-label="Room"]'),
      plan = page.locator('section.cv-card[aria-label="Lisbon plan"]');
    await expect(page.getByRole("combobox", { name: "Canvas" })).toHaveValue(TRIP);
    await expect(room.getByText("I'll buy the train tickets.")).toBeVisible();
    await expect(plan.getByText("Land at 10:40")).toBeAttached();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await shoot(page, "canvas-phone");

    await plan.scrollIntoViewIfNeeded();
    const scrolled = await page.locator(".cv-stage").evaluate((node) => node.scrollTop);
    await plan.tap();
    await expect
      .poll(async () => (await plan.locator(".cv-frame").boundingBox())!.height)
      .toBeGreaterThan(700);
    await shoot(page, "canvas-phone-page");
    await page.goBack();
    await expect(room).toBeVisible();
    expect(await page.locator(".cv-stage").evaluate((node) => node.scrollTop)).toBe(scrolled);

    await room.tap();
    const latest = room.getByText("I'll buy the train tickets.");
    await expect(latest).toBeInViewport();
    await room.getByRole("textbox", { name: "Message" }).fill("Seats 14 and 15.");
    await room.getByRole("button", { name: "Send", exact: true }).tap();
    await expect(room.getByText("Seats 14 and 15.")).toBeInViewport();
    await shoot(page, "canvas-phone-room");
    await page.getByRole("button", { name: "Close Room" }).tap();
    await page.getByRole("combobox", { name: "Canvas" }).selectOption({ label: "Work" });
    await expect(page.getByText("This canvas has no widgets yet.")).toBeVisible();
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});
