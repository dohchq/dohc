import { expect, test, type Locator, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { createRecord } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import {
  approveAppInWindow,
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasTable,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

const appRoot = "shop";
const datasetPath = `${appRoot}/data/dataset.json`;
const table = (name: string, sqlName: string) => ({
  name,
  sqlName,
  primaryKey: "id",
  fields: [
    { name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
    { name: "Item", sqlColumn: "item", type: "text", required: true },
  ],
});
const descriptor = {
  formatVersion: 2,
  datasetId: "c0020000-0000-4000-8000-000000000002",
  name: "Shop",
  tables: [table("Sales", "sales"), table("Notes", "notes")],
  operations: ["sales", "notes"].flatMap((name) => [
    {
      name: `add-${name}`,
      label: "Add",
      table: name,
      kind: "create",
      access: "link",
      readOnly: false,
      fields: ["item"],
    },
    {
      name: `read-${name}`,
      label: "Read",
      table: name,
      kind: "read",
      access: "link",
      readOnly: true,
      fields: ["id", "item"],
    },
  ]),
};
const definition = parseDatasetDefinition(descriptor, { descriptorPath: datasetPath });
const itemOf = (table: string) =>
  definition.tables
    .find(({ sqlName }) => sqlName === table)!
    .fields.find((field) => "sqlColumn" in field && field.sqlColumn === "item")!.fieldId;
const appSource = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useApp } from "dohc/app";
const ITEM = ${JSON.stringify({ sales: itemOf("sales"), notes: itemOf("notes") })};
function Shop() {
  const app = useApp();
  const [done, setDone] = useState(0);
  const add = async (table: "sales" | "notes", item: string) => {
    await app.invoke("add-" + table, { values: { [ITEM[table]]: item } });
    setDone((count) => count + 1);
  };
  return (
    <main style={{ font: "16px system-ui", padding: 24 }}>
      <h1>Shop</h1>
      <button id="sell" onClick={() => void add("sales", "Tea")}>Sell tea</button>
      <button id="note" onClick={() => void add("notes", "Buy milk")}>Note</button>
      <p id="done">{done}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<AppProvider><Shop /></AppProvider>);
`;

type Recording = Window & { dohcSparks?: { travels: number; edges: number } };
/** Counts every spark the window draws, so a short one counts however slowly the test looks. */
async function recordSparks(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen = ((window as Recording).dohcSparks = { travels: 0, edges: 0 });
    new MutationObserver((changes) => {
      for (const node of changes.flatMap(({ addedNodes }) => [...addedNodes]))
        if (node instanceof HTMLElement) {
          if (node.className === "cv-spark") seen.travels += 1;
          if (node.className === "cv-spark-edge") seen.edges += 1;
        }
    }).observe(document.body, { childList: true, subtree: true });
  });
}
const sparks = (page: Page) => page.evaluate(() => (window as Recording).dohcSparks!);

/** Clicks and reads inside the app's sandboxed frame, which Playwright can't reach. */
async function inApp({ app }: LaunchedDesktopApp, widget: Locator, script: string) {
  const guestId = await widget
    .getByTestId("app-view-webview")
    .evaluate((view) => (view as HTMLElement & { getWebContentsId(): number }).getWebContentsId());
  return app.evaluate(
    async ({ webContents }, input) => {
      const frame = webContents
        .fromId(input.guestId)
        ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
      return frame ? ((await frame.executeJavaScript(input.script, true)) as string | null) : null;
    },
    { guestId, script },
  );
}

/** Asks for the shop's Collection as dohc's command line does. */
const askShop = <T>(temp: TempWorkspace, actor: "human" | "agent", request: object) =>
  sendCliRequest(
    {
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "dataset",
      args: { cwd: temp.rootPath, actor, request },
    } as Parameters<typeof sendCliRequest>[0],
    { stateDir: temp.homeDir },
  ) as Promise<T>;

/** Lets the shop keep its Collection here, then opens it to the app. */
async function approveShop(page: Page, temp: TempWorkspace, workspaceId: string) {
  const { preparationId, revision } = await askShop<{
    preparationId: string;
    revision: { revisionSha256: string };
  }>(temp, "human", { action: "prepare", workspaceId, descriptorPath: datasetPath });
  const { revisionSha256 } = revision;
  expect(
    await askShop(temp, "human", { action: "approve", workspaceId, preparationId, revisionSha256 }),
  ).toMatchObject({ kind: "approved" });
  await approveAppInWindow(page, workspaceId, appRoot);
}

test("a sale in an app travels to the list beside it, and nothing else does", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      {
        path: `${appRoot}/app.publish.json`,
        contents: JSON.stringify({
          version: APP_PUBLISH_VERSION,
          entryPath: "app.tsx",
          datasets: {
            shop: {
              kind: "dataset",
              datasetPath,
              operations: descriptor.operations.map(({ name }) => name),
            },
          },
        }),
      },
      { path: `${appRoot}/app.tsx`, contents: appSource },
      { path: datasetPath, contents: JSON.stringify(descriptor, null, 2) },
      {
        path: `${appRoot}/data/schema.sql`,
        contents: ["sales", "notes"]
          .map(
            (name) =>
              `CREATE TABLE ${name}(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,_record_version INTEGER NOT NULL DEFAULT 1);\n`,
          )
          .join(""),
      },
      { path: `${appRoot}/data/operations.js`, contents: generateDatasetOperations(definition) },
    ]);
    const opened = (desktop = await launchDesktopApp({ workspace: temp }));
    const { page } = opened;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    for (const path of [`${appRoot}/app.publish.json`, `${appRoot}/app.tsx`, datasetPath])
      await waitForWorkspaceFile(page, workspaceId, path);
    await waitForCliEndpoint(temp.homeDir);
    await approveShop(page, temp, workspaceId);
    await createCanvas(page);
    const shopId = await (await placeCanvasApp(page, appRoot)).getAttribute("data-cv-id");
    const shop = page.locator(`[data-cv-id="${shopId}"]`);
    const sales = await placeCanvasTable(page, "Sales", "Shop");
    const notes = await placeCanvasTable(page, "Notes", "Shop");
    // Side by side and all in view, with room between them.
    await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Tidy widgets" }).click();
    await cameraStill(page);
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    const done = () =>
      inApp(opened, shop, `document.querySelector("#done")?.textContent ?? null`).catch(() => null);
    await expect.poll(done, { timeout: 60_000 }).toBe("0");
    const press = (id: string, times = 1) =>
      inApp(
        opened,
        shop,
        `for (let i = 0; i < ${times}; i += 1) document.querySelector("#${id}").click()`,
      );
    const rows = (list: Locator, text: string) => list.getByText(text, { exact: true });
    await recordSparks(page);

    // One sale, one spark, though two lists of the same Collection are beside the app.
    await press("sell");
    await expect(rows(sales, "Tea")).toHaveCount(1);
    await expect.poll(() => sparks(page)).toEqual({ travels: 1, edges: 2 });
    // It takes itself away.
    await expect(page.locator(".cv-spark, .cv-spark-edge")).toHaveCount(0);
    await press("note");
    await expect(rows(notes, "Buy milk")).toHaveCount(1);
    await expect.poll(() => sparks(page)).toEqual({ travels: 2, edges: 4 });

    // Neither the person's own record nor an agent's comes from the app.
    await createRecord(sales, "Mine");
    await page.keyboard.press("Escape");
    await expect(rows(sales, "Mine")).toHaveCount(1);
    const { dataset } = await askShop<{
      dataset: {
        revision: number;
        revisionSha256: string;
        operations: { operationId: string; name: string }[];
      };
    }>(temp, "agent", { action: "describe", workspaceId, datasetPath });
    await askShop(temp, "agent", {
      action: "invoke",
      workspaceId,
      datasetPath,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId: dataset.operations.find(({ name }) => name === "add-sales")!.operationId,
      input: { values: { [itemOf("sales")]: "Agent" } },
      idempotencyKey: "spark-agent",
    });
    await expect(rows(sales, "Agent")).toHaveCount(1);

    // A canvas that was away shows the sale, and no spark for it.
    const tabs = page.locator(".cv-tabs button");
    const here = page.locator(".cv-tabs button[aria-current]");
    const name = (await here.textContent())!;
    await createCanvas(page);
    await press("sell");
    await expect.poll(done).toBe("3");
    await tabs.filter({ hasText: name }).first().click();
    await expect(rows(sales, "Tea")).toHaveCount(2);
    // Long enough for one to have come.
    await page.waitForTimeout(1_000);
    expect(await sparks(page)).toEqual({ travels: 2, edges: 4 });

    // Nor is there one for a sale made while the list showed a search without it.
    await sales.getByRole("button", { name: "Widget settings" }).click();
    await page.getByRole("menuitem", { name: "Search and filter" }).click();
    await sales.getByRole("searchbox").fill("Mine");
    await expect(rows(sales, "Tea")).toHaveCount(0);
    await press("sell");
    await expect.poll(done).toBe("4");
    await page.waitForTimeout(1_000);
    await sales.getByRole("searchbox").fill("");
    await expect(rows(sales, "Tea")).toHaveCount(3);
    await page.waitForTimeout(1_000);
    expect(await sparks(page)).toEqual({ travels: 2, edges: 4 });

    // Three sales at once are one or two sparks, never three on top of each other.
    await press("sell", 3);
    await expect(rows(sales, "Tea")).toHaveCount(6);
    await expect.poll(async () => (await sparks(page)).travels).toBeGreaterThan(2);
    expect((await sparks(page)).travels).toBeLessThan(5);

    // Without motion, both edges still say it. On Linux dohc asks the system itself.
    if (process.platform !== "linux") {
      // Let the burst end, so this sale is one of its own.
      await page.waitForTimeout(1_000);
      const { travels, edges } = await sparks(page);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await press("sell");
      await expect.poll(() => sparks(page)).toEqual({ travels, edges: edges + 2 });
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
