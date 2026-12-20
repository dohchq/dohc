import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace, relayJson } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("a canvas owner includes, updates and removes one Library app for one person", async ({}, info) => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  const workspaceId = "canvas-app-home";
  const owner = "canvas-app-owner";
  const person = "ben";
  let relay: SyncRelayHandle | null = null;
  let desktop: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    const { baseUrl } = relay;
    await claimRelayWorkspace({ baseUrl, token: `test:${owner}`, workspaceId });
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: baseUrl, ownerUserId: owner },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: baseUrl,
      relayUrl: baseUrl,
      userId: owner,
      email: `${owner}@dohc.test`,
      token: `test:${owner}`,
    });
    await writeWorkspaceFiles(workspace, [
      {
        path: "Tally/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      { path: "Tally/main.ts", contents: 'document.body.textContent="Fair tally";' },
    ]);
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150" } });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, "Tally/app.publish.json");
    const title = await createCanvas(page);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByLabel("Search library").fill("Tally");
    await page.getByRole("button", { name: /^Add .+, app, Tally$/ }).click();
    await expect(page.locator('[data-cv-kind="app"]')).toHaveCount(1);
    await createCanvas(page);
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: title, exact: true })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Share canvas…" }).click();
    const sheet = page.getByTestId("share-dialog");
    await sheet.getByTestId("share-email").fill(`${person}@dohc.test`);
    await sheet.getByTestId("share-create").click();
    const level = sheet.locator('[data-testid^="share-person-access-"]').first();
    await expect(level).toContainText("Can view", { timeout: 30_000 });
    const grantId = (await level.getAttribute("data-testid"))!.slice("share-person-access-".length);
    const inventory = async () => {
      const result = await relayJson(
        baseUrl,
        `test:${owner}`,
        `/sync/${workspaceId}/app-publications?canvasGrantId=${grantId}`,
      );
      expect(result.status, result.body).toBe(200);
      return (
        JSON.parse(result.body) as { apps: Array<{ reference: string; publicationId: string }> }
      ).apps;
    };
    expect(await inventory()).toEqual([]);
    const manage = async () => {
      await level.click();
      await page.getByRole("menuitem", { name: "Manage apps…" }).click();
    };
    await manage();
    const panel = sheet.getByRole("region", { name: /^Apps for / });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await button("Review").click();
    await expect(button("Include app")).toBeVisible({ timeout: 30_000 });
    await sheet.screenshot({ path: info.outputPath("include.png") });
    await button("Include app").click();
    await expect(button("Remove")).toBeVisible({ timeout: 30_000 });
    const first = await inventory();
    expect(first).toHaveLength(1);
    await button("Done").click();
    await manage();
    await button("Review").click();
    await button("Update app").click();
    await expect(button("Remove")).toBeVisible({ timeout: 30_000 });
    const next = await inventory();
    expect(next).toHaveLength(1);
    expect(next[0]!.reference).toBe(first[0]!.reference);
    expect(next[0]!.publicationId).not.toBe(first[0]!.publicationId);
    await sheet.screenshot({ path: info.outputPath("included.png") });
    await button("Remove").click();
    await expect(button("Review")).toBeEnabled();
    expect(await inventory()).toEqual([]);
    await expect(level).toContainText("Can view");
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
