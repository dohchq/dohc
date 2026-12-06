import { expect, test, type Page } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  copyAppLink,
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  revealExplorerPath,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const OWNER = "app-link-rename-owner";
const ORIGINAL = "First app version";
const UPDATED = "Updated app version";
const source = (text: string) =>
  `const heading = document.createElement("h1");\nheading.textContent = ${JSON.stringify(text)};\ndocument.body.append(heading);\n`;

async function renameFolder(page: Page, from: string, to: string) {
  await revealExplorerPath(page, from);
  const folder = explorerRow(page, from);
  await folder.click();
  await folder.press("F2");
  const name = page.getByRole("textbox", { name: "New name" });
  await name.fill(to);
  await name.press("Enter");
  await expect(explorerRow(page, to)).toBeVisible();
  await expect(folder).toHaveCount(0);
}

test("@app-link-rename a published app keeps its view link across folder renames", async ({}, info) => {
  test.fixme(
    true,
    "After Explorer renames the app, the base view link still names the old folder and the new folder shows Not published.",
  );
  test.setTimeout(240_000);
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
    const credentials = {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: OWNER,
      token: `test:${OWNER}`,
    };
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await writeWorkspaceFiles(workspace, [
      {
        path: "stats/app.publish.json",
        contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
      },
      { path: "stats/main.ts", contents: source(ORIGINAL) },
    ]);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(workspace, credentials);
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({
      workspace,
      env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
    const { page, app } = desktop;
    const { browser } = shared;
    const publication = page.getByTestId("app-publication-dialog");
    const linkRow = publication.getByTestId("app-publish-link");
    const linkState = linkRow.getByTestId("app-publish-link-state");
    const approveAgain = linkRow.getByRole("button", { name: "Approve again", exact: true });
    const publish = publication.getByRole("button", { name: "Publish", exact: true });
    const close = publication.getByRole("button", { name: "Close", exact: true });
    const openSharing = async (folder: string) => {
      await openExplorerHome(page);
      await page.locator(`[data-testid="sites-row"][data-root="${folder}"]`).click();
      await page
        .getByTestId("site-preview-page")
        .getByRole("button", { name: "Review and open app", exact: true })
        .click();
      await expect(publication).toBeVisible();
    };
    const seeApp = async (url: string, heading: string, screenshot: string) => {
      const guest = await browser.newPage();
      await openAppLink(guest, url);
      await expect(
        guest.frameLocator("iframe").getByRole("heading", { name: heading }),
      ).toBeVisible();
      await guest.screenshot({ path: info.outputPath(screenshot) });
      await guest.close();
    };

    await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, "stats/app.publish.json");
    const appUrl = await test.step("1. Publish a view link and open it as a visitor", async () => {
      await openSharing("stats");
      await linkRow.getByRole("button", { name: "Create link", exact: true }).click();
      await expect(publication.getByTestId("app-publication-link-note")).toHaveText(
        "dohc made a view link to stats. Only you have it until you copy it.",
      );
      await publish.click();
      await expect(linkState).toHaveText("Published");
      const url = await copyAppLink(info, app, linkRow);
      expect(new URL(url).searchParams.get("app")).toBeTruthy();
      await close.click();
      await seeApp(url, ORIGINAL, "1-published-app.png");
      return url;
    });

    await test.step("2. Rename the app folder in Explorer", async () => {
      await renameFolder(page, "stats", "weekly-stats");
    });

    await test.step("3. Open the same link after the unchanged app moves", async () => {
      await expect(publication).toBeHidden();
      await openSharing("weekly-stats");
      await expect(linkState).toHaveText("Published");
      await expect(approveAgain).toHaveCount(0);
      await publication.screenshot({ path: info.outputPath("3-owner-link.png") });
      await close.click();

      await seeApp(appUrl, ORIGINAL, "3-renamed-app.png");
      const baseUrl = new URL(appUrl);
      baseUrl.searchParams.delete("app");
      const guest = await browser.newPage();
      await guest.goto(baseUrl.href);
      await expect(
        guest.getByRole("banner").getByText("weekly-stats", { exact: true }),
      ).toBeVisible();
      await expect(guest.getByRole("banner").getByText("View only", { exact: true })).toBeVisible();
      await guest.screenshot({ path: info.outputPath("3-renamed-folder.png") });
      await guest.close();
    });

    await test.step("4. Edit, rename, and approve the new version on the same link", async () => {
      const entry = "weekly-stats/main.ts";
      await revealExplorerPath(page, entry);
      await explorerRow(page, entry).click();
      await page
        .getByTestId("view-text-editor")
        .locator(".cm-content")
        .fill(source(UPDATED).trimEnd());
      await expect
        .poll(async () => (await readFile(join(workspace.rootPath, entry), "utf8")).trimEnd())
        .toBe(source(UPDATED).trimEnd());

      await renameFolder(page, "weekly-stats", "monthly-stats");
      await openSharing("monthly-stats");
      await expect(linkState).toHaveText("Link paused");
      await expect(approveAgain).toBeVisible();
      await publication.screenshot({ path: info.outputPath("4-paused-link.png") });

      const guest = await browser.newPage();
      await openAppLink(guest, appUrl);
      await expect(
        guest.getByRole("status").filter({ hasText: "Could not open the app." }),
      ).toBeVisible();
      await guest.screenshot({ path: info.outputPath("4-paused-visitor.png") });
      await guest.close();

      await approveAgain.click();
      await expect(publication.getByTestId("app-publication-source-paths")).toContainText(
        "monthly-stats/main.ts",
      );
      await publish.click();
      await expect(linkState).toHaveText("Published");
      await seeApp(appUrl, UPDATED, "4-approved-app.png");
    });
    expect(shared.failures).toEqual([]);
  } catch (error) {
    const visitor = shared?.browser.contexts().at(-1)?.pages().at(-1);
    await visitor
      ?.screenshot({ path: info.outputPath("failed-visitor.png"), timeout: 5_000 })
      .catch(() => undefined);
    if (relay)
      await info.attach("relay logs", {
        body: JSON.stringify(relay.diagnostics()),
        contentType: "application/json",
      });
    throw error;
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
