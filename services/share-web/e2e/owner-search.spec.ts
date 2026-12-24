import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { marker, newCanvas } from "@dohc/workspace-contracts/canvas";
import type { ServerCopies } from "../../sync-relay/src/serverCopies";
import { openWorkspaceFixture } from "./workspaceFixture";

// Ana searches their home in a browser, from a canvas and from Files, at laptop and phone widths. Real viewer,
// share-web and relay; only the engine's own search is replaced. `accountOperations.e2e.test.ts` runs the real one.
const workspaceId = "home-ana",
  TRIP = "11111111-1111-4111-8111-111111111111",
  REF = "a".repeat(43);
const PAGES: Record<string, string> = {
  "trip/Lisbon plan.md": "# Lisbon\n\nLand at 10:40, then the metro to Baixa.",
  "trip/Getting around.md": "# Getting around\n\nThe metro closes at one.",
  "trip/Packing.md": "# Packing\n\nWalking shoes.",
};

/** A copy of the home whose engine finds pages by plain text, and a way to make the server busy. */
function searchableCopy() {
  const state = { busy: false, preparing: false };
  const sendRequest = async (request: {
    id: number;
    method: string;
    params: { query: string };
  }) => {
    if (request.method !== "retrieval.query") throw Error(`Unexpected ${request.method}`);
    const query = request.params.query.toLowerCase();
    return {
      id: request.id,
      result: {
        versionId: "main",
        results: Object.entries(PAGES)
          .filter(([, text]) => text.toLowerCase().includes(query))
          .map(([path, text]) => ({
            id: path,
            kind: "page",
            title: text.split("\n")[0]!.slice(2),
            path,
            objectId: `object-${path}`,
            snippet: text.split("\n").at(-1)!,
            matchedTerms: [query],
            related: [],
          })),
        neighbors: [],
        complete: true,
        indexBuilding: false,
        policyDegraded: false,
        mountsCovered: true,
        sharedChannelRowsUncovered: 0,
        truncated: false,
      },
    };
  };
  const copies = {
    hold: () => {},
    filling: () => state.preparing,
    withServerCopy: async (
      _owner: string,
      _workspaceId: string,
      visitor: { signal: AbortSignal },
      work: (replica: unknown) => Promise<unknown>,
    ) => {
      // While the server makes its copy, a visit waits until it gives up.
      if (state.preparing)
        await new Promise((_resolve, reject) =>
          visitor.signal.addEventListener("abort", () => reject(visitor.signal.reason), {
            once: true,
          }),
        );
      return await work({ client: { sendRequest }, workspace: "copy", sync: async () => {} });
    },
  } as unknown as ServerCopies;
  return { state, copies: () => (state.busy ? undefined : copies) };
}

async function openHome(browser: Browser, testInfo: TestInfo) {
  const copy = searchableCopy();
  const fixture = await openWorkspaceFixture(browser, workspaceId, undefined, copy.copies);
  await fixture.owner(`/sync/workspaces/${workspaceId}/name`, {
    method: "PUT",
    body: JSON.stringify({ name: "Ana's home" }),
  });
  for (const [path, text] of Object.entries(PAGES)) await fixture.write(path, text);
  await fixture.write(
    marker(TRIP),
    JSON.stringify({
      ...newCanvas("Lisbon trip", TRIP),
      cards: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          reference: REF,
          z: 1,
          bounds: { x: 0, y: 0, width: 460, height: 340 },
        },
      ],
    }),
  );
  await fixture.owner(`/sync/${workspaceId}/log`, {
    method: "POST",
    body: JSON.stringify({
      originId: "owner-references",
      ops: [],
      workReferences: [
        {
          reference: REF,
          target: {
            kind: "file",
            versionId: "main",
            objectId: "object-trip/Lisbon plan.md",
          },
          createdAtMs: 1,
        },
      ],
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
  return { ...fixture, copy, shoot };
}

test("an owner finds a page from their canvas with the keyboard", async ({ browser }, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, storage, copy, failures, newPage, signIn, shoot } = home;
  try {
    const page = await newPage();
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=`);
    await signIn(page, "ana@example.test");
    const plan = page.getByRole("region", { name: "Lisbon plan" }),
      dialog = page.getByRole("dialog", { name: "Search" }),
      field = dialog.getByRole("textbox"),
      note = dialog.getByRole("status"),
      button = page.getByRole("button", { name: "Search", exact: true });
    await expect(plan.getByText("Land at 10:40")).toBeVisible();

    // Escape closes it and gives focus back to what opened it.
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();

    // A page on this canvas opens in its widget.
    await page.keyboard.press("Control+k");
    await field.fill("metro");
    await expect(note).toHaveText("2 pages");
    await shoot(page, "search-laptop");
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByRole("link", { name: /Lisbon/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Close Lisbon plan" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Any other opens in Files.
    await page.keyboard.press("Control+k");
    await field.fill("closes");
    await dialog.getByRole("link", { name: /Getting around/ }).click();
    await expect(page).toHaveURL(
      `${viewer}/s/workspace/owner/${workspaceId}?file=trip%2FGetting%20around.md`,
    );
    await expect(page.getByText("The metro closes at one.").last()).toBeVisible();

    // It says nothing matched only when it looked.
    await page.keyboard.press("Control+k");
    await field.fill("ferry");
    await expect(note).toHaveText(/^No pages match/);
    copy.state.busy = true;
    await field.fill("shoes");
    await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(note).not.toHaveText(/^No pages match/);
    await shoot(page, "search-busy");
    copy.state.busy = false;
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(dialog.getByRole("link", { name: /Packing/ })).toBeVisible();
    copy.state.preparing = true;
    await field.fill("land");
    await expect(note).toContainText("still getting this home ready to search", {
      timeout: 15_000,
    });
    await expect(dialog.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await shoot(page, "search-preparing");
    // Nobody presses anything: the page finds it by itself once the copy is there.
    copy.state.preparing = false;
    await expect(dialog.getByRole("link", { name: /Lisbon/ })).toBeVisible({ timeout: 15_000 });
    storage.setShowOnPhone({ workspaceId, userId: "owner", showOnPhone: false });
    await field.fill("metro");
    await expect(note).toContainText("Show on phone is off");
    await shoot(page, "search-off");
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});

test("an owner finds a page at phone width", async ({ browser }, testInfo) => {
  const home = await openHome(browser, testInfo);
  const { viewer, failures, newPage, signIn, shoot } = home;
  try {
    const page = await newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    await page.goto(`${viewer}/s/workspace/owner/${workspaceId}?canvas=`);
    await signIn(page, "ana@example.test");
    const dialog = page.getByRole("dialog", { name: "Search" });
    await expect(page.getByText("Land at 10:40")).toBeAttached();
    await shoot(page, "canvas-phone");
    await page.getByRole("button", { name: "Search", exact: true }).tap();
    await dialog.getByRole("textbox").fill("metro");
    await expect(dialog.getByRole("link")).toHaveCount(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    for (const target of [
      dialog.getByRole("button", { name: "Close" }),
      dialog.getByRole("link").first(),
    ])
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await shoot(page, "search-phone");
    home.copy.state.preparing = true;
    await dialog.getByRole("textbox").fill("shoes");
    await expect(dialog.getByRole("status")).toContainText("still getting this home ready", {
      timeout: 15_000,
    });
    await shoot(page, "search-preparing-phone");
    home.copy.state.preparing = false;
    await expect(dialog.getByRole("link", { name: /Packing/ })).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole("textbox").fill("metro");
    await expect(dialog.getByRole("link")).toHaveCount(2);
    // The screen below the results is still search.
    await page.touchscreen.tap(195, 700);
    await expect(dialog.getByRole("link")).toHaveCount(2);
    await dialog.getByRole("link", { name: /Getting around/ }).tap();
    await expect(page.getByText("The metro closes at one.").last()).toBeVisible();
    await shoot(page, "files-phone");
    expect(failures).toEqual([]);
  } finally {
    await home.close();
  }
});
