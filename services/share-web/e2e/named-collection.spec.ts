import { test, expect } from "@playwright/test";
import { openWorkspaceFixture, screenshots } from "./workspaceFixture";
import { namedDocumentLimits } from "./namedRecipientFixture";
import { AMOUNT, DATASET, EDIT, ITEM, LIST, openTripBudget, revision } from "./tripBudget";

test("a teammate invited by name edits a Collection's records in the browser, and the owner sees each change", async ({
  browser,
}, testInfo) => {
  let budget: Awaited<ReturnType<typeof openTripBudget>>;
  const fixture = await openWorkspaceFixture(browser, "w", async (storage, directory) => {
    budget = await openTripBudget(storage, directory, "w");
    const { host, owner } = budget;
    for (const userId of ["ben", "cara"])
      storage.createShare({
        share: {
          shareId: `${userId}-share`,
          workspaceId: "w",
          granterUserId: "owner",
          selectorJson: JSON.stringify({ paths: ["trip"], versionId: null }),
          createdAtMs: 1,
        },
        grant: {
          grantId: `${userId}-grant`,
          shareId: `${userId}-share`,
          principalKind: "user",
          principalUserId: userId,
          principalEmail: null,
          access: "edit",
          generation: 1,
          status: "active",
          createdAtMs: 1,
          revokedAtMs: null,
          parentGrantId: null,
        },
      });
    host.setDataGrant(owner, {
      workspaceId: "w",
      datasetId: DATASET,
      grantId: "ben-grant",
      grant: {
        operationIds: [LIST, EDIT],
        discover: true,
        revision: 1,
        revisionSha256: revision.revisionSha256,
      },
    });
    return host;
  });
  const { host, owner, stamp, ownerRows } = budget!;
  const { viewer, newPage, signIn, failures } = fixture;
  const open = async (who: "ben" | "cara") => {
    const page = await newPage({ viewport: { width: 1180, height: 760 } });
    await page.route("**/api/live/named-documents", (route) =>
      route.fulfill({
        json: {
          subjectName: "Trip",
          sharerName: "Ana (owner@example.test)",
          access: "edit",
          userId: who,
          workspaceId: `named:${who}-grant`,
          shareId: `${who}-share`,
          grantId: `${who}-grant`,
          limits: namedDocumentLimits,
          files: [],
        },
      }),
    );
    await page.goto(`${viewer}/s/edit/${who}-grant`);
    await signIn(page, `${who}@example.test`);
    return page;
  };
  const amountOf = async (item: string) =>
    (await ownerRows()).find((row) => row.values[ITEM] === item)?.values[AMOUNT];
  const shoot = screenshots(testInfo);
  try {
    const page = await open("ben");
    await page.getByRole("button", { name: "Trip budget" }).click();
    const table = page.getByRole("region", { name: "Trip budget" });
    await expect(table.getByRole("columnheader")).toHaveText(["Item", "Amount", "Paid"]);
    await expect(table.getByRole("row")).toHaveCount(4);
    await shoot(page, "collection-table");

    const hotel = table.getByRole("button", { name: "Edit Amount: 960" });
    await hotel.focus();
    await page.keyboard.press("Enter");
    const input = table.getByRole("textbox", { name: "Amount, Hotel" });
    await expect(input).toBeFocused();
    await input.fill("1010");
    await shoot(page, "collection-editing");
    await page.keyboard.press("Enter");
    await expect(table.getByRole("button", { name: "Edit Amount: 1010" })).toBeFocused();
    await expect(page.getByRole("status")).toContainText("Saved");
    expect(await amountOf("Hotel")).toBe(1010);

    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);

    await table.getByRole("button", { name: "Edit Item: Museum passes" }).click();
    await page.keyboard.type(" and tours");
    await page.keyboard.press("Escape");
    await expect(table.getByRole("button", { name: "Edit Item: Museum passes" })).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("End");
    await page.keyboard.type(" and tours");
    await page.keyboard.press("Enter");
    await expect(
      table.getByRole("button", { name: "Edit Item: Museum passes and tours" }),
    ).toBeFocused();

    await table.getByRole("button", { name: "Edit Amount: 1010" }).click();
    await input.selectText();
    await page.keyboard.type("1-2");
    await page.keyboard.press("Enter");
    await expect(table.getByRole("alert")).toHaveText("Enter a number");
    await expect(input).toBeFocused();
    expect(await amountOf("Hotel")).toBe(1010);
    await page.keyboard.press("Escape");

    await table.getByRole("button", { name: "Edit Amount: 2560" }).click();
    await table.getByRole("textbox", { name: "Amount, Flights" }).fill("2400");
    const flights = (await ownerRows()).find((row) => row.values[ITEM] === "Flights")!;
    await host.invoke(owner, {
      ...stamp,
      operationId: EDIT,
      input: { id: flights.id, expectedVersion: flights.version, values: { [AMOUNT]: 2600 } },
      idempotencyKey: crypto.randomUUID(),
    });
    await page.keyboard.press("Enter");
    await expect(table.getByRole("alert")).toHaveText(/This row changed since it loaded/);
    await expect(table.getByRole("textbox", { name: "Amount, Flights" })).toHaveValue("2400");
    expect(await amountOf("Flights")).toBe(2600);
    await shoot(page, "collection-stale");
    await table.getByRole("button", { name: "Load current row" }).click();
    await expect(table.getByRole("alert")).toHaveCount(0);
    await table.getByRole("textbox", { name: "Amount, Flights" }).press("Enter");
    await expect(table.getByRole("button", { name: "Edit Amount: 2400" })).toBeVisible();
    expect(await amountOf("Flights")).toBe(2400);

    await table.getByRole("button", { name: "Edit Paid: No" }).first().click();
    await page.keyboard.press("Space");
    await page.keyboard.press("Enter");
    await expect(table.getByRole("button", { name: "Edit Paid: Yes" })).toHaveCount(1);
    await page.close();

    const cara = await open("cara");
    await expect(cara.getByRole("navigation", { name: "Shared files" })).toContainText(
      "Refresh files",
    );
    await expect(cara.getByRole("button", { name: "Trip budget" })).toHaveCount(0);
    await cara.close();
    expect(failures).toEqual([]);
  } finally {
    await fixture.close();
  }
});
