import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

type Bridge = Pick<DohcDesktopBridge, "cloudEnableSync">;
const WORKSPACE_ID = "new-note-format";

test("a new note in a synced workspace is format 2 @new-note-format", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(temp, WORKSPACE_ID);
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      env: { DOHC_RELAY_ENGINE_API_MIN: "2" },
    });
    await seedWorkspaceRegistry(temp, [{ workspaceId: WORKSPACE_ID, rootPath: temp.rootPath }]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: "e2e-new-note-format",
    });
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await page.evaluate(async (workspaceId) => {
      await (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.cloudEnableSync({
        workspaceId,
      });
    }, WORKSPACE_ID);
    await expect(page.getByTestId("sync-status")).toHaveAttribute("data-state", "synced", {
      timeout: 60_000,
    });

    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByLabel("Page title")).toBeFocused();
    await page.keyboard.type("Trip");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Pack bags.");
    const editor = page.getByTestId("markdown-editor").first();
    await expect(editor).toHaveAttribute("data-note-format", "2", { timeout: 15_000 });
    await expect
      .poll(() => readFile(join(temp.rootPath, "Trip.md"), "utf8").catch(() => ""), {
        timeout: 20_000,
      })
      .toMatch(/Pack bags\.\s*$/);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
