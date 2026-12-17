import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { basename } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  setCanvasTheme,
  waitForWorkspaceReady,
} from "./helpers/workspace";

// A workspace's standing warnings outlive a switch: each workspace toasts its
// own once, a switch back files the rows without a toast, and a dismissed row
// stays gone. File › Open recent switches the window to another workspace and
// the shell remounts, so this is the path that proves the warnings' memory
// lives outside it.

const A = "warnings-switch-a";
const B = "warnings-switch-b";
const CLOUD = "This workspace is inside OneDrive";
const SHARE = "This workspace is on a network share";

// File › Open recent, as a person picks it. The window's title names the
// workspace it shows, by its folder.
async function switchTo(app: ElectronApplication, page: Page, rootPath: string): Promise<void> {
  const name = basename(rootPath);
  await app.evaluate(({ Menu }, label) => {
    const file = Menu.getApplicationMenu()?.items.find((item) => item.label === "File");
    const recent = file?.submenu?.items.find((item) => item.label === "Open recent");
    const entry = recent?.submenu?.items.find((item) => item.label === label);
    if (!entry) throw new Error(`File › Open recent has no ${label}`);
    entry.click();
  }, name);
  await expect(page).toHaveTitle(name);
  await waitForWorkspaceReady(page);
}

// From now on, main's sync status for one workspace, both the one an open
// answers with and every later read, also reports live editing refused for a
// share and a file its sharing declined, as a shared workspace would.
// Electron looks the handler up on each invoke, so every later call carries
// them.
async function warnAboutSharing(app: ElectronApplication, workspaceId: string): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, input) => {
      type InvokeHandler = (...args: unknown[]) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, InvokeHandler> })
        ._invokeHandlers;
      for (const channel of input.channels) {
        const original = handlers.get(channel);
        if (!original) throw new Error(`main has no handler for ${channel}`);
        handlers.set(channel, async (...args: unknown[]) => {
          const status = (await original(...args)) as Record<string, unknown>;
          const payload = args[1] as { workspaceId?: unknown } | undefined;
          if (payload?.workspaceId !== input.workspaceId) return status;
          // Main's own answer to an open, before the warnings are added.
          if (channel === "desktop:open-workspace")
            (globalThis as OpenSeen).__dohcOpenNamedLiveEditing = "ownerLivePausedPaths" in status;
          return { ...status, hasOwnerLiveRefusals: true, sharingDeclined: [input.declined] };
        });
      }
    },
    {
      channels: ["desktop:open-workspace", "desktop:get-sync-status"],
      workspaceId,
      declined: {
        path: "notes/large.md",
        objectId: "object-1",
        versionId: "main",
        lineagePruned: false,
        headBlobSha256: "a".repeat(64),
        constraint: "MAX_YDOC_UPDATE_BYTES",
        limitBytes: 262_144,
        observedBytes: 280_001,
      },
    },
  );
}

type OpenSeen = { __dohcOpenNamedLiveEditing?: boolean };

async function unreadNotices(page: Page): Promise<number> {
  const label = await page.getByTestId("notice-center-toggle").getAttribute("aria-label");
  return Number(/(\d+) unread/.exec(label ?? "")?.[1] ?? 0);
}

test("@workspace-warnings-switch a workspace's warnings return quietly after a switch and stay dismissed", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  const other = await createSiblingWorkspaceDir(temp, "workspace-b");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, A);
    await seedWorkspaceManifest(other, B);
    await seedWorkspaceRegistry(temp, [
      { workspaceId: A, rootPath: temp.rootPath },
      { workspaceId: B, rootPath: other.rootPath },
    ]);
    desktop = await launchDesktopApp({
      workspace: temp,
      env: { DOHC_TEST_CLOUD_SYNC_FOLDER: "OneDrive", DOHC_TEST_NETWORK_SHARE: "1" },
    });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const toast = (title: string) =>
      page.getByTestId("workspace-shell-notice").filter({ hasText: title });
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    const row = (title: string) => notices.locator("[data-notice-row]").filter({ hasText: title });

    // The shell shows one workspace toast at a time; the cloud warning is
    // filed last, so it holds the toast and the network share waits in Notices.
    await expect(toast(CLOUD)).toBeVisible();
    for (const theme of ["light", "dark"] as const) {
      await setCanvasTheme(page, theme);
      await page.getByTestId("notice-center-toggle").click();
      await expect(row(CLOUD)).toHaveCount(1);
      await expect(row(SHARE)).toHaveCount(1);
      await notices.screenshot({
        path: test.info().outputPath(`workspace-warnings-${theme}.png`),
      });
      await page.keyboard.press("Escape");
    }

    // The other workspace hears its own warnings; back here, the rows return
    // without a toast.
    await switchTo(app, page, other.rootPath);
    await expect(toast(CLOUD)).toBeVisible();
    await switchTo(app, page, temp.rootPath);
    await page.getByTestId("notice-center-toggle").click();
    await expect(row(CLOUD)).toHaveCount(1);
    await expect(row(SHARE)).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(toast(CLOUD)).toHaveCount(0);
    await expect(toast(SHARE)).toHaveCount(0);

    // A dismissed row stays gone across a switch away and back.
    await page.getByTestId("notice-center-toggle").click();
    await row(CLOUD).getByRole("button", { name: "Dismiss notice", exact: true }).click();
    await expect(row(CLOUD)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await switchTo(app, page, other.rootPath);
    await switchTo(app, page, temp.rootPath);
    await page.getByTestId("notice-center-toggle").click();
    await expect(row(SHARE)).toHaveCount(1);
    await expect(row(CLOUD)).toHaveCount(0);
    await notices.screenshot({
      path: test.info().outputPath("workspace-warnings-after-dismiss-dark.png"),
    });
    // Copy in a row's Details puts its report on the clipboard.
    await row(SHARE).getByRole("button", { name: "Details", exact: true }).click();
    await row(SHARE).getByRole("button", { name: "Copy details", exact: true }).click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toContain("network-share");
    await page.keyboard.press("Escape");
    await expect(toast(CLOUD)).toHaveCount(0);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Warnings read from sync status keep their memory across a switch too: a
// closed toast stays closed and a dismissed row stays gone.
test("@status-warnings-switch a closed status toast and a dismissed status row stay away after a switch", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  const other = await createSiblingWorkspaceDir(temp, "workspace-b");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, A);
    await seedWorkspaceManifest(other, B);
    await seedWorkspaceRegistry(temp, [
      { workspaceId: A, rootPath: temp.rootPath },
      { workspaceId: B, rootPath: other.rootPath },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const refusalsToast = page.getByTestId("owner-live-refusals-toast");
    const declinedToast = page.getByTestId("sharing-declined-toast");
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    const row = (text: string) => notices.locator("[data-notice-row]").filter({ hasText: text });
    const REFUSALS = "Some shares could not start live editing";

    // A fresh mount reads the status again, so A announces both.
    await warnAboutSharing(app, A);
    await switchTo(app, page, other.rootPath);
    await switchTo(app, page, temp.rootPath);
    await expect(refusalsToast).toBeVisible();
    await expect(declinedToast).toBeVisible();
    // Main's open answer names live editing as every later read does, so the
    // first status after a switch cannot read as a recovery.
    expect(await app.evaluate(() => (globalThis as OpenSeen).__dohcOpenNamedLiveEditing)).toBe(
      true,
    );
    await page.screenshot({ path: test.info().outputPath("status-warnings-announced.png") });
    const announced = await unreadNotices(page);

    // Close the refusals toast and dismiss the declined file's row.
    await refusalsToast
      .getByRole("button", { name: "Dismiss live editing refusals notice", exact: true })
      .click();
    await expect(refusalsToast).toHaveCount(0);
    await page.getByTestId("notice-center-toggle").click();
    await row("large.md").getByRole("button", { name: "Dismiss notice", exact: true }).click();
    await expect(row("large.md")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(declinedToast).toHaveCount(0);

    // Away and back: once A's status is read, one fewer unread row and no toast.
    await switchTo(app, page, other.rootPath);
    await switchTo(app, page, temp.rootPath);
    await expect.poll(() => unreadNotices(page)).toBe(announced - 1);
    await expect(refusalsToast).toHaveCount(0);
    await expect(declinedToast).toHaveCount(0);
    await page.getByTestId("notice-center-toggle").click();
    await expect(row(REFUSALS)).toHaveCount(1);
    await expect(row("large.md")).toHaveCount(0);
    await notices.screenshot({ path: test.info().outputPath("status-warnings-after-switch.png") });
    await page.keyboard.press("Escape");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
