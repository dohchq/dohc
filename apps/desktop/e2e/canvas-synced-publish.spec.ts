import { expect, test } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  copyAppLink,
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

const OWNER = "canvas-synced-publish-owner";
const LIST = "Orders";
const APP = "orders-form";

test("@canvas-synced-publish a synced canvas publishes an app from the widget menu and manages it in Settings", async ({}, info) => {
  test.setTimeout(300_000);
  const workspace = await createTempWorkspace();
  const workspaceId = randomUUID();
  const exchangeKey = randomBytes(32).toString("base64url");
  let desktop: LaunchedDesktopApp | null = null;
  let relay: SyncRelayHandle | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    const token = `test:${OWNER}`;
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: OWNER,
      token,
    });
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({
      workspace,
      env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
    const { page, app } = desktop;
    await expect(
      page.getByRole("button", { name: "New canvas", exact: true }).first(),
    ).toBeVisible();
    await waitForCliEndpoint(workspace.homeDir);

    const cli = async <T = Record<string, unknown>>(command: string, verb: string, input: object) =>
      JSON.parse(
        (
          await runDohcCli(workspace, [
            command,
            verb,
            JSON.stringify({ workspaceId, ...input }),
            "--json",
          ])
        ).stdout,
      ) as T;

    await test.step("Create a Collection and approve its form app locally", async () => {
      const definition = datasetDefinitionFromDrafts({
        name: LIST,
        schemaPath: `${LIST}/schema.sql`,
        operationsPath: `${LIST}/operations.js`,
        fields: [{ name: "Name", type: "text", required: true, unique: false }],
      });
      expect(await cli("dataset", "create", { definition })).toMatchObject({ kind: "approved" });
      const datasetPath = `${LIST}/dataset.json`;
      const { dataset } = await cli<{
        dataset: {
          revision: number;
          revisionSha256: string;
          tables: Array<{ tableId: string; fields: Array<{ fieldId: string; name: string }> }>;
          operations: Array<{ operationId: string; name: string }>;
        };
      }>("dataset", "describe", { datasetPath });
      const createOp = dataset.operations.find((entry) => entry.name === "records.create")!;
      const nameField = dataset.tables[0]!.fields.find((entry) => entry.name === "Name")!;
      expect(
        await cli("dataset", "createForm", {
          datasetPath,
          revision: dataset.revision,
          revisionSha256: dataset.revisionSha256,
          tableId: dataset.tables[0]!.tableId,
          createOperationId: createOp.operationId,
          appRoot: APP,
          title: "Orders form",
          fieldIds: [nameField.fieldId],
        }),
      ).toMatchObject({ kind: "form-created" });
      const prepared = await cli<{ approvalId: string; candidateDigest: string }>(
        "app",
        "prepareLocal",
        { appRoot: APP },
      );
      await cli("app", "approve", {
        approvalId: prepared.approvalId,
        candidateDigest: prepared.candidateDigest,
      });
    });

    await test.step("Place the app widget on a synced Canvas", async () => {
      await createCanvas(page);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      const search = page.getByLabel("Search library");
      await search.fill(APP);
      await page.getByRole("button", { name: new RegExp(`^Add .+, app, ${APP}$`) }).click();
      await expect(search).toBeHidden();
      await expect(
        page.locator('article[data-cv-kind="app"]').filter({ visible: true }),
      ).toBeVisible();
    });

    const appUrl =
      await test.step("Publish from the widget menu with readable link labels", async () => {
        await page.getByRole("button", { name: "Fit to canvas" }).click();
        await page
          .locator('article[data-cv-kind="app"]')
          .filter({ visible: true })
          .getByRole("button", { name: "Widget settings" })
          .click();
        await page.getByRole("menuitem", { name: "Publish app", exact: true }).click();
        const dialog = page.getByTestId("app-publication-dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText("Approved on this device")).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: "Remove approval" })).toHaveCount(0);
        const linkRow = dialog.getByTestId("app-publish-link");
        await expect(linkRow).toBeVisible();
        await linkRow.getByRole("button", { name: "Create link", exact: true }).click();
        await dialog.getByRole("button", { name: "Publish", exact: true }).click();
        await expect(
          dialog
            .getByRole("status")
            .filter({ hasText: "App published. Anyone with the link can open it." }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath("1-synced-publish-dialog.png") });
        const url = await copyAppLink(info, app, linkRow);

        await dialog.getByRole("button", { name: "Manage publications", exact: true }).click();
        const select = dialog.getByLabel("Publication share link");
        await expect(select).toBeEnabled();
        await expect(select.locator("option", { hasText: `View link to ${APP}` })).toHaveCount(1);
        const options = await select
          .locator("option")
          .evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""));
        expect(options).toContain(`View link to ${APP}`);
        for (const label of options) {
          expect(label).not.toMatch(/[0-9a-f]{8}/i);
        }
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(dialog).toBeHidden();
        return url;
      });

    await test.step("A visitor opens the published link and submits a response", async () => {
      const guest = await shared!.browser.newPage();
      guest.on("pageerror", (error) => shared!.failures.push(error.message));
      await openAppLink(guest, appUrl);
      const form = guest.frameLocator("iframe");
      await form.getByLabel("Name", { exact: false }).fill("Synced Canvas Visitor");
      await form.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("Response received.");
      await guest.close();
    });

    await test.step("Settings → Published apps lists the synced publication and reopens it", async () => {
      await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: /Published apps/ }).click();
      const row = page.getByRole("button", { name: new RegExp(`${APP}.*Published`) });
      await expect(row).toBeVisible();
      await page.screenshot({ path: info.outputPath("2-synced-settings-published-apps.png") });
      await row.click();
      const dialog = page.getByTestId("app-publication-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("app-publish-link-state")).toHaveText("Published");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
    });

    expect(shared.failures).toEqual([]);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    try {
      await shared?.close();
    } finally {
      try {
        await relay?.stop();
      } finally {
        await cleanupDesktopWorkspace(desktop, workspace);
      }
    }
  }
});
