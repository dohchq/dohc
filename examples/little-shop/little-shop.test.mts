import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createDevSources } from "../../apps/desktop/src/dev/devSources.ts";
import { unguardedCollections } from "../../apps/desktop/src/testing/collectionsHolder.ts";
import { openStagedExample } from "../../apps/desktop/src/testing/stagedExample.ts";
import { createLocalAppLaunchHost } from "../../apps/desktop/src/workspaces/localAppLaunch.ts";
import { createLocalDatasetHost } from "../../apps/desktop/src/workspaces/localDatasetHost.ts";
import { datasetId } from "./stock/dataset.json";

async function shop() {
  const { host, staged, workspaceRoot } = await openStagedExample({
    name: "little-shop",
    personId: "seller",
    capacityBytes: 8 * 1024 * 1024,
    lookupApproved: true,
  });
  const signal = new AbortController().signal;
  async function approve(appRoot: string) {
    const { adapter } = createDevSources({ root: resolve(import.meta.dirname, ".."), appRoot });
    const { stageId, reviewDigest } = await staged.stage({
      appRoot,
      deferredWrites: [],
      adapter,
      signal,
    });
    const { publicationId, authorityRevision } = await staged.approve({
      stageId,
      reviewDigest,
      signal,
      fromWindow: true,
    });
    return {
      publicationId,
      authorityRevision,
      call: (operation: string, input = {}, idempotencyKey = randomUUID()) =>
        host.apps.request(publicationId, "invoke", {
          authorityRevision,
          operation,
          input,
          idempotencyKey,
        }),
    };
  }
  const counter = await approve("little-shop/counter");
  const catalogue = await approve("little-shop/catalogue");
  const revision = host.approvedArtifacts(datasetId).revision;
  async function rows(name: string) {
    const action = revision.definition.operations.find((op) => op.name === name)!;
    const reply = await host.invoke({
      datasetId,
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      operationId: action.operationId,
      input: {},
      idempotencyKey: randomUUID(),
    });
    return (
      reply.result as { rows: { id: string; version: number; values: Record<string, unknown> }[] }
    ).rows;
  }
  return { host, counter, catalogue, rows, signal, workspaceRoot };
}

it("keeps the whole customer folder public and binds only the stock read", async () => {
  const folder = join(import.meta.dirname, "catalogue");
  const manifest = JSON.parse(await readFile(join(folder, "app.publish.json"), "utf8"));
  expect((await readdir(folder)).sort()).toEqual(
    ["app.publish.json", "dohc.json", ...manifest.inputs].sort(),
  );
  expect(manifest.dataset.operations).toEqual(["listItems"]);
  expect(manifest.inputs).toEqual([
    "index.tsx",
    "prints.tsx",
    "paper.css",
    "gallery.css",
    "ferry.jpg",
    "lemons.jpg",
    "night.jpg",
  ]);
});

it("sells the last copy once across both apps and can undo it once", async () => {
  const { counter, catalogue, rows, host, workspaceRoot } = await shop();
  const ferry = { itemId: "ferry" };
  const stock = (remaining: number) => ({
    result: [
      { id: "ferry", name: "Last Ferry", priceCents: 2800, remaining },
      expect.anything(),
      expect.anything(),
    ],
  });
  await expect(catalogue.call("listItems")).resolves.toMatchObject(stock(1));
  for (const op of ["sellOne", "cancelSale", "tableSales"]) {
    await expect(catalogue.call(op, ferry)).rejects.toThrow(/not approved/);
  }
  const key = randomUUID();
  const sale = () => counter.call("sellOne", { ...ferry, priceCents: 1 }, key);
  await expect(sale()).resolves.toMatchObject({ result: { priceCents: 2800 } });
  await expect(sale()).resolves.toMatchObject({ replayed: true });
  await expect(counter.call("sellOne", ferry)).rejects.toThrow("Last Ferry is sold out.");
  await expect(catalogue.call("listItems")).resolves.toMatchObject(stock(0));
  const sales = await rows("tableSales");
  expect(sales).toHaveLength(1);
  expect(Object.values(sales[0].values)).toEqual(expect.arrayContaining(["Sold", "ferry", 2800]));
  const undo = () => counter.call("cancelSale", { id: sales[0].id });
  await undo();
  await expect(undo()).rejects.toThrow("already cancelled");
  await expect(counter.call("listItems")).resolves.toMatchObject(stock(1));
  expect(Object.values((await rows("tableSales"))[0].values)).toContain("Cancelled");
  expect((await rows("tableItems")).find((item) => item.id === "ferry")?.version).toBe(3);

  const race = await Promise.allSettled([
    counter.call("sellOne", ferry),
    counter.call("sellOne", ferry),
  ]);
  expect(race.filter((reply) => reply.status === "fulfilled")).toHaveLength(1);
  expect(await rows("tableSales")).toHaveLength(2);
  await host.close();
  const reopened = await createLocalDatasetHost({
    workspaceId: "w",
    workspaceRoot,
    holder: unguardedCollections,
    localPersonId: () => "seller",
  });
  try {
    await expect(
      reopened.apps.request(catalogue.publicationId, "invoke", {
        authorityRevision: catalogue.authorityRevision,
        operation: "listItems",
        input: {},
        idempotencyKey: randomUUID(),
      }),
    ).resolves.toMatchObject(stock(0));
  } finally {
    await reopened.close();
  }
}, 30000);

it.runIf(process.env.LITTLE_SHOP_RENDER === "1")(
  "updates two live shelves and a standalone catalogue",
  async () => {
    const { chromium } = await import("@playwright/test");
    const { host, counter, catalogue, signal, rows } = await shop();
    const out = resolve(import.meta.dirname, "../../.agent-artifacts/little-shop");
    await mkdir(out, { recursive: true });
    const browser = await chromium.launch();
    const launcher = await createLocalAppLaunchHost({
      backend: host.apps,
      lifetime: signal,
      isolated: true,
    });
    try {
      async function open(publicationId: string, width: number, height: number) {
        const page = await browser.newPage({ viewport: { width, height } });
        await page.goto(await launcher.launch(publicationId, signal));
        const frame = page.frameLocator("iframe").first();
        await frame.getByText("Last one").waitFor({ timeout: 10000 });
        return {
          frame,
          page,
          async capture(name: string) {
            await frame
              .locator("img")
              .evaluateAll((images) =>
                Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
              );
            expect(
              await frame.locator("body").evaluate((body) => body.scrollWidth <= innerWidth),
            ).toBe(true);
            await page.screenshot({ path: join(out, name + ".png") });
          },
        };
      }
      const wide = await open(counter.publicationId, 760, 520);
      const fair = await open(counter.publicationId, 390, 480);
      const gallery = await open(catalogue.publicationId, 1080, 740);
      await wide.capture("shop");
      await fair.capture("fair");
      await gallery.capture("catalogue");
      await fair.frame.getByRole("button", { name: "Sell one · Last Ferry" }).click();
      for (const view of [wide, fair, gallery])
        await view.frame.getByText("Sold out").first().waitFor();
      expect(await rows("tableSales")).toHaveLength(1);
      await wide.capture("shop-after");
      await fair.capture("fair-after");
      await gallery.capture("catalogue-after");
      await gallery.page.setViewportSize({ width: 375, height: 812 });
      await gallery.frame.getByRole("button", { name: "Night Watch" }).click();
      await gallery.frame.getByRole("heading", { name: "Night Watch" }).waitFor();
      await gallery.capture("phone");
      await fair.frame.getByRole("button", { name: "Undo sale" }).click();
      await wide.frame.getByText("Last one").waitFor();
      await fair.frame.getByText("Last Ferry returned to stock.").waitFor();
    } finally {
      await browser.close();
      await launcher.close();
    }
  },
  60000,
);
