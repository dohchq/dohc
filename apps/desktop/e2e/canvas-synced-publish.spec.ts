import { expect, test } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
import { fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint, type DohcCliFailure } from "./helpers/dohcCli";
import {
  copyAppLink,
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  approveAppInWindow,
  cleanupDesktopWorkspace,
  canvasWidget,
  createCanvas,
  createTempWorkspace,
  placeCanvasApp,
  placeCanvasTable,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

const OWNER = "canvas-synced-publish-owner";
const LIST = "Orders";
const APP = "orders-form";
const BOARD = "orders-board";
const CANVAS = "Autumn market orders, suppliers and volunteers in one place";
const PERSON = "a.volunteer.with.a.very.long.address.for.the.autumn.market@example-community.test";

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
    const launch = () =>
      launchDesktopApp({
        workspace,
        env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
      });
    desktop = await launch();
    const { app } = desktop;
    let page = desktop.page;
    await expect(
      page.getByRole("button", { name: "New canvas", exact: true }).first(),
    ).toBeVisible();
    await waitForCliEndpoint(workspace.homeDir);

    /** No folder moved, so dohc never says that a shared app's link couldn't follow one, not even for a moment. */
    const noMoveNotice = async () => {
      const { notices } = await page.evaluate(() => window.dohcDesktop!.listNotices({}));
      expect(notices.filter(({ kind }) => kind === "share-move-failed")).toEqual([]);
      expect(desktop!.logs.filter(({ text }) => text.includes("shared app move"))).toEqual([]);
    };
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
      await approveAppInWindow(page, workspaceId, APP);
    });

    await test.step("Place the app widget on a synced Canvas", async () => {
      await createCanvas(page);
      await placeCanvasTable(page, LIST);
      await placeCanvasApp(page, APP);
    });

    const deploy = () =>
      cli<{ kind: string; first: boolean; unchanged?: true }>("app", "deploy", {
        appRoot: APP,
        operationId: randomUUID(),
      });
    const refused = () =>
      deploy().then(
        ({ kind }) => kind,
        (error: DohcCliFailure) => error.stdout + error.stderr,
      );
    const PUBLISH_APP = "open the app’s widget menu and choose Publish app";
    const waits = page.getByTestId("workspace-shell-notice").filter({ hasText: "waits for you" });
    const center = page.getByTestId("notice-center");
    const waiting = async (count: number) => {
      await page.getByTestId("notice-center-toggle").click();
      await expect(center.getByText("waits for you")).toHaveCount(count);
    };
    /** The whole window, for the notice in both themes. */
    const shots = async (name: string) => {
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}.png`),
          animations: "disabled",
        });
      }
    };
    await test.step("An agent can't open the app's list to a link, and makes no link for it", async () => {
      const refusal = await refused();
      expect(refusal).toContain(`asks to use ${LIST}, and no one has shared that yet`);
      expect(refusal).toContain(PUBLISH_APP);
      expect(await cli("app", "list", { appRoot: APP })).toMatchObject({ publications: [] });
      // The person hears it too, and it opens Publish app.
      await expect(waits).toContainText(`${APP} waits for you`);
      await expect(waits).toContainText(`For people with the link, it asks to use ${LIST}.`);
      await shots("0-link-notice");
      await waits.getByRole("button", { name: "Dismiss workspace notice" }).click();
      await waiting(1);
      await shots("0-link-notices");
      await center.getByRole("button", { name: "Publish app" }).click();
      const dialog = page.getByTestId("app-publication-dialog");
      await expect(dialog.getByTestId("app-publish-link")).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      // Looking isn't publishing.
      await waiting(1);
      await page.keyboard.press("Escape");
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
        await expect(linkRow).toContainText("files in");
        await expect(linkRow).toContainText(APP);
        await dialog.screenshot({ path: info.outputPath("synced-folder-scope.png") });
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
        await waiting(0);
        await page.keyboard.press("Escape");
        return url;
      });

    await test.step("An agent updates the published app within its access, and no further", async () => {
      const file = (path: string) => join(workspace.rootPath, APP, path);
      const saved = await readFile(file("app.publish.json"), "utf8");
      const manifest = JSON.parse(saved);
      const binding = manifest.dataset ?? Object.values(manifest.datasets)[0];
      const { dataset } = await cli<{
        dataset: { operations: Array<{ operationId: string; name: string }> };
      }>("dataset", "describe", { datasetPath: `${LIST}/dataset.json` });
      const list = dataset.operations.find((entry) => entry.name === "records.list")!;
      if (binding.operations) binding.operations.push(list.name);
      else binding.operationIds.push(list.operationId);
      await writeFile(file("app.publish.json"), JSON.stringify(manifest, null, 2));
      await expect
        .poll(refused, { timeout: 60_000 })
        .toContain(`asks to run "records.list" in ${LIST}`);
      await writeFile(file("app.publish.json"), saved);
      const source = await readFile(file("frontend.js"), "utf8");
      await writeFile(file("frontend.js"), source.replaceAll("Orders form", "Orders form 2"));
      await expect
        .poll(async () => (await deploy()).unchanged ?? false, { timeout: 60_000 })
        .toBe(false);
      expect(await deploy()).toMatchObject({ kind: "deployed", first: false, unchanged: true });
    });

    await test.step("An app an agent can't include for a person opens that person's apps", async () => {
      const { dataset } = await cli<{
        dataset: { datasetId: string; operations: Array<{ operationId: string; name: string }> };
      }>("dataset", "describe", { datasetPath: `${LIST}/dataset.json` });
      const list = dataset.operations.find((entry) => entry.name === "records.list")!;
      const folder = join(workspace.rootPath, BOARD);
      await mkdir(folder);
      await writeFile(join(folder, "index.js"), "document.body.textContent = 'Orders board';");
      await writeFile(
        join(folder, "app.publish.json"),
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          dataset: {
            kind: "dataset",
            datasetPath: `${LIST}/dataset.json`,
            operationIds: [list.operationId],
          },
        }),
      );
      await writeFile(join(folder, "dohc.json"), JSON.stringify({ title: BOARD }));
      await approveAppInWindow(page, workspaceId, BOARD);
      await placeCanvasApp(page, BOARD);

      const current = page.locator("[data-current-canvas]");
      const canvasFolder = `canvas-${await current.getAttribute("data-current-canvas")}`;
      await page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: (await current.getAttribute("aria-label"))!, exact: true })
        .click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(CANVAS);
      await page.keyboard.press("Enter");
      await expect(current).toHaveAttribute("aria-label", CANVAS);

      const sharing = ["share", "canvas", CANVAS, "--to", PERSON, "--list", dataset.datasetId];
      const { shareId, grantId } = JSON.parse(
        (await runDohcCli(workspace, ["--json", ...sharing])).stdout,
      ) as { shareId: string; grantId: string };
      const layout = join(workspace.rootPath, canvasFolder, "canvas.dohc.json");
      const { cards } = JSON.parse(await readFile(layout, "utf8")) as {
        cards: Array<{ reference: string }>;
      };
      const include = async () => {
        const { generation } = await cli<{ generation: number }>("app", "list", {
          canvasGrantId: grantId,
        });
        const canvas = {
          reference: cards.at(-1)!.reference,
          generation,
          expectedCurrentPublicationId: null,
        };
        const prepared = await cli<{ approvalId: string; candidateDigest: string }>(
          "app",
          "prepare",
          { appRoot: BOARD, shareId, grantId, canvas },
        );
        const { approvalId, candidateDigest } = prepared;
        return cli("app", "approve", { approvalId, candidateDigest });
      };
      const refusal = await include().then(
        () => "included",
        (error: DohcCliFailure) => error.stdout + error.stderr,
      );
      expect(refusal).toContain("no one has shared that yet. Only a person can include it");
      expect(refusal).not.toContain(PERSON);
      await expect(waits).toContainText(`${BOARD} waits for you`);
      await expect(waits).toContainText(`For ${PERSON}, it asks to use ${LIST}.`);
      await shots("3-person-notice");
      await waits.getByRole("button", { name: "Dismiss workspace notice" }).click();
      await waiting(1);
      await shots("3-person-notices");
      // Agents don't read who it is for.
      expect((await runDohcCli(workspace, ["notices", "list", "--json"])).stdout).not.toContain(
        PERSON,
      );

      await center.getByRole("button", { name: "Manage apps" }).click();
      const apps = page.getByRole("region", { name: `Apps for ${PERSON}` });
      await expect(apps.getByText(BOARD, { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(apps.getByRole("button", { name: "Done" })).toBeInViewport({ ratio: 1 });
      await expect(apps).toBeFocused();
      await expect(
        page.getByTestId("share-dialog").getByRole("heading", { name: `Share ${CANVAS}` }),
      ).toBeVisible();
      await shots("4-manage-apps");
      const row = apps.locator("div").filter({ hasText: BOARD }).first();
      await row.getByRole("button", { name: "Review" }).click();
      await apps.getByRole("button", { name: "Include app" }).click();
      await expect(apps.getByText("Included")).toBeVisible();
      await page.getByTestId("share-dialog").getByRole("button", { name: "Close" }).click();
      await waiting(0);
      await page.keyboard.press("Escape");
    });

    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    await noMoveNotice();
    // The app's own log names neither the person nor what waits.
    expect(desktop.logs.filter((entry) => JSON.stringify(entry).includes(PERSON))).toEqual([]);
    await desktop.close();
    desktop = null;
    await test.step("A visitor submits while the synced owner is closed", async () => {
      const guest = await shared!.browser.newPage();
      guest.on("pageerror", (error) => shared!.failures.push(error.message));
      await openAppLink(guest, appUrl);
      const form = guest.frameLocator("iframe");
      await expect(form.getByText("Orders form 2").first()).toBeVisible();
      await form.getByLabel("Name", { exact: false }).fill("Synced Canvas Visitor");
      await form.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("Response received.");
      await guest.close();
    });

    desktop = await launch();
    page = desktop.page;
    const expectOneOrder = async () => {
      const names = await fieldCells(canvasWidget(page, LIST), "Name");
      await expect(names.filter({ hasText: "Synced Canvas Visitor" })).toHaveCount(1);
    };
    await test.step("The synced owner reopens the canvas and sees one response", expectOneOrder);
    await noMoveNotice();

    await test.step("Settings → Published apps reopens the synced publication and stops an active visitor", async () => {
      await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: /Published apps/ }).click();
      const row = page.getByRole("button", { name: new RegExp(`${APP}.*Published`) });
      await expect(row).toBeVisible();
      await expect(row).toContainText("Anyone with the link");
      await page.screenshot({ path: info.outputPath("2-synced-settings-published-apps.png") });
      await row.click();
      const dialog = page.getByTestId("app-publication-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("app-publish-link-state")).toHaveText("Published");
      const guest = await shared!.browser.newPage();
      await openAppLink(guest, appUrl);
      await expect(
        guest.frameLocator("iframe").getByLabel("Name", { exact: false }),
      ).toBeEditable();
      await dialog.getByRole("button", { name: "Unpublish for anyone with the link" }).click();
      await expect(page.getByText(/share link still works/i)).toBeVisible();
      await page.getByRole("button", { name: "Unpublish app", exact: true }).click();
      await expect(dialog.getByTestId("app-publish-link-state")).toHaveText("Not published");
      await expect(guest.getByText("This app session ended. Reopen the share link.")).toBeVisible({
        timeout: 45_000,
      });
      await guest.close();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
    });

    await test.step("The old link refuses a new launch and the owner keeps one order", async () => {
      const fresh = await shared!.browser.newPage();
      const response = fresh.waitForResponse("**/api/apps/launch");
      await openAppLink(fresh, appUrl);
      expect((await response).status()).toBe(404);
      await expect(
        fresh.getByRole("status").filter({ hasText: "Could not open the app." }),
      ).toBeVisible();
      await expect(fresh.locator('iframe[title="Shared app"]')).toHaveCount(0);
      await fresh.close();
      await expectOneOrder();
    });

    await test.step("A record of moves dohc can't follow shows after a sync, until Try again works", async () => {
      const record = join(workspace.rootPath, ".dohc", "local", "share-moves.json");
      const moveNotices = () =>
        page.evaluate(async () => {
          const { notices } = await window.dohcDesktop!.listNotices({});
          return notices.filter(({ kind }) => kind === "share-move-failed").length;
        });
      expect(desktop!.logs.filter(({ level }) => level === "pageerror")).toEqual([]);
      await desktop!.close();
      await writeFile(record, "{");
      desktop = await launch();
      page = desktop.page;
      await expect.poll(moveNotices, { timeout: 60_000 }).toBe(1);
      await rm(record);
      await page.evaluate(
        (id) => window.dohcDesktop!.retryShareMove({ workspaceId: id }),
        workspaceId,
      );
      await expect.poll(moveNotices).toBe(0);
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
