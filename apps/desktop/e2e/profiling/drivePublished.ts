import { expect, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { appLinkUrl } from "../../src/renderer/appReviewCollectionContext";
import { parsePage } from "../../src/renderer/transactionalCollectionModel";
import { desktopRoot, launchDesktopApp } from "../helpers/desktopApp";
import { claimRelayWorkspace } from "../helpers/relayPeer";
import {
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "../helpers/sharedDatasetBrowser";
import { spawnSyncRelay } from "../helpers/syncRelay";
import {
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  manageList,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  widgetMenu,
} from "../helpers/workspace";

const workspaceId = "drive-orders";
const appRoot = "orders-form";
const userId = "e2e-owner";

async function publish(page: Page) {
  await createCanvas(page);
  const orders = await createCanvasList(page, "Orders");
  await manageList(orders, "Create form");
  const create = page.getByTestId("create-dataset-form-dialog");
  await create.getByRole("button", { name: "Create form", exact: true }).click();
  await expect(create).toBeHidden();
  const widget = page.locator('article[data-cv-kind="app"]');
  await widget.getByRole("button", { name: "Allow and open", exact: true }).click();
  await expect(widget.getByTestId("app-view-webview")).toBeVisible();
  await widgetMenu(widget, "Publish app");
  const dialog = page.getByTestId("app-publication-dialog");
  const link = dialog.getByTestId("app-publish-link");
  await link.getByRole("button", { name: "Create link", exact: true }).click();
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(link.getByTestId("app-publish-link-state")).toHaveText("Published");
  const { url, id } = await page.evaluate(
    async ({ workspaceId, appRoot }) => {
      const api = window.dohcDesktop!;
      const listed = await api.publishOwnerApp({ action: "list", workspaceId, appRoot });
      if (listed.kind !== "listed") throw Error("No publications");
      const published = listed.publications.find((row) => row.active && row.linkCurrent)!;
      const { links } = await api.listRelayShareLinks({ workspaceId });
      const link = links.find(
        (row) => row.grantId === published.grantId && row.shareId === published.shareId,
      );
      return { url: link?.url, id: published.publicationId };
    },
    { workspaceId, appRoot },
  );
  const address = appLinkUrl(url, id);
  if (!address || new URL(address).origin !== sharedDatasetViewerOrigin)
    throw Error("Missing test publication");
  return address;
}

async function responses(page: Page, datasetPath: string) {
  const result = await page.evaluate(
    async ({ workspaceId, datasetPath }) => {
      const api = window.dohcDesktop!;
      const described = await api.dataset({ action: "describe", workspaceId, datasetPath });
      if (described.kind !== "description") throw Error("Cannot describe Orders");
      const { revision, revisionSha256, operations, tables } = described.dataset;
      const name = tables[0]!.fields.find((field) => field.name === "Name")!.fieldId;
      const operationId = operations.find((op) => op.name === "records.list")!.operationId;
      const answer = await api.dataset({
        workspaceId,
        datasetPath,
        revision,
        revisionSha256,
        operationId,
        action: "invoke",
        input: { limit: 50 },
        idempotencyKey: crypto.randomUUID(),
      });
      if (answer.kind !== "invoked") throw Error("Orders unavailable");
      return { name, records: answer.result };
    },
    { workspaceId, datasetPath },
  );
  const { rows, nextCursor } = parsePage(result.records, [result.name]);
  expect(nextCursor).toBeNull();
  return rows.map((row) => row.values[result.name]).sort();
}

export async function published(
  rtt: number,
  count: number,
  cleanup: Array<() => Promise<void>>,
  record: (action: string, start: number) => void,
) {
  const workspace = await createTempWorkspace();
  cleanup.push(workspace.cleanup);
  const exchangeKey = randomBytes(32).toString("base64url");
  const launch = (port?: number) =>
    spawnSyncRelay({
      compiledMain: join(desktopRoot, "../../services/sync-relay/dist/main.js"),
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      port,
      appPublications: true,
      linkBoundary: {
        linkKey,
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
  const linkKey = randomBytes(32).toString("base64url");
  let relay = await launch();
  cleanup.push(() => relay.stop());
  const shared = await startSharedDatasetBrowser({
    relayUrl: relay.baseUrl,
    exchangeKey,
    clientRttMs: rtt,
  });
  cleanup.push(shared.close);
  const token = `test:${userId}`;
  await claimRelayWorkspace({ baseUrl: relay.baseUrl, token, workspaceId });
  await seedWorkspaceManifest(workspace, workspaceId);
  await seedWorkspaceRegistry(workspace, [
    {
      workspaceId,
      rootPath: workspace.rootPath,
      remote: { serverUrl: relay.baseUrl, ownerUserId: userId },
    },
  ]);
  await seedCloudCredentials(workspace, {
    userId,
    token,
    relayUrl: relay.baseUrl,
    serverUrl: relay.baseUrl,
  });
  const owner = await launchDesktopApp({ workspace });
  let address: string;
  try {
    await openWorkspaceFromFirstRun(owner.page, workspace);
    address = await publish(owner.page);
  } finally {
    await owner.close();
  }

  const acknowledged: string[] = [];
  for (let i = 0; i < count; i++) {
    const guest = await shared.browser.newPage();
    guest.on("pageerror", (error) => shared.failures.push(error.message));
    try {
      const token = randomUUID();
      const start = performance.now();
      await openAppLink(guest, address);
      const form = guest.frameLocator("iframe");
      await form.getByLabel("Name", { exact: false }).fill(token);
      record("published", start);
      const submitted = performance.now();
      await form.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("Response received.");
      record("acknowledgement", submitted);
      acknowledged.push(token);
    } finally {
      await guest.close();
    }
  }
  expect(shared.failures).toEqual([]);
  await relay.stop();
  relay = await launch(relay.port);
  shared.restart();
  const reopened = await launchDesktopApp({ workspace });
  cleanup.push(reopened.close);
  await openWorkspaceFromFirstRun(reopened.page, workspace);
  const { dataset } = JSON.parse(
    await readFile(join(workspace.rootPath, appRoot, "app.publish.json"), "utf8"),
  );
  await expect
    .poll(() => responses(reopened.page, dataset.datasetPath))
    .toEqual(acknowledged.sort());
  expect(await responses(reopened.page, dataset.datasetPath)).toEqual(acknowledged);
}
