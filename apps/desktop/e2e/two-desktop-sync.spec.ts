import { expect, test, type Page } from "@playwright/test";
import { DOCUMENT_END } from "./helpers/keys";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { openLiveDaemonWorkspace } from "./helpers/daemonSeed";
import { createWorkspaceEngineCapture } from "../src/workspaces/workspaceEngineCapture";
import { waitForPathMoments } from "../src/workspaces/waitForPathMoments";
import { launchDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import { withEngineDb } from "./helpers/engineDb";
import { spawnSyncRelay } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  closeHomeFile,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
  chooseJoinFolder,
} from "./helpers/workspace";

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
type Workspace = Awaited<ReturnType<typeof createTempWorkspace>>;
type Relay = Awaited<ReturnType<typeof spawnSyncRelay>>;

async function seedSharedWorkspace(
  workspaceId: string,
  first: Workspace,
  second: Workspace,
): Promise<Relay> {
  const relay = await spawnSyncRelay({ dbPath: join(first.baseDir, "relay", "relay.sqlite") });
  try {
    const seedRoot = join(first.baseDir, "seed");
    await mkdir(seedRoot);
    const source = await openLiveDaemonWorkspace({ workspaceId, rootPath: seedRoot });
    const capture = createWorkspaceEngineCapture({
      ...source.workspace,
      rustEngineSessions: source.sessions,
    });
    try {
      const remote = source.relay.bind({
        ...source.workspace,
        relay: { baseUrl: relay.baseUrl, token: "test:e2e-user" },
      });
      await remote.claim();
      await writeFile(join(seedRoot, "shared.md"), "# Shared\n\nStarting together.\n");
      await waitForPathMoments(capture, "shared.md", 1);
      expect((await remote.push()).pushed).toBeGreaterThan(0);
    } finally {
      try {
        await capture.stop();
      } finally {
        await source.close();
      }
    }
    for (const workspace of [first, second])
      await seedCloudCredentials(workspace, {
        serverUrl: relay.baseUrl,
        relayUrl: relay.baseUrl,
        userId: "e2e-user",
        email: "studio-owner@example.test",
      });
    return relay;
  } catch (error) {
    await relay.stop();
    throw error;
  }
}

async function joinWorkspace(
  workspace: Workspace,
  workspaceId: string,
  relayUrl: string,
): Promise<Desktop> {
  const desktop = await launchDesktopApp({
    workspace,
    env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
  });
  try {
    await desktop.page.getByTestId("first-run-join-synced").click();
    await desktop.page.getByRole("button", { name: "Use a workspace code" }).click();
    await desktop.page.getByTestId("join-sync-code").fill(`dohc-sync:${workspaceId}:${relayUrl}`);
    await chooseJoinFolder(desktop.page);
    await desktop.page.getByTestId("join-workspace-start").click();
    await waitForWorkspaceReady(desktop.page);
    await waitForWorkspaceFile(desktop.page, workspaceId, "shared.md");
    return desktop;
  } catch (error) {
    await desktop.close();
    throw error;
  }
}

async function syncState(page: Page, workspaceId: string) {
  return page.evaluate(async (workspaceId) => {
    const api = (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop;
    return {
      sync: await api.getSyncStatus({ workspaceId }),
      conflicts: await api.listWorkspaceVersionConflicts({ workspaceId }),
    };
  }, workspaceId);
}

async function logSyncStatus(
  workspaceId: string,
  desktops: ReadonlyArray<readonly [string, Desktop | null]>,
) {
  for (const [name, desktop] of desktops) {
    if (!desktop || desktop.page.isClosed()) continue;
    const status = await syncState(desktop.page, workspaceId).catch((error) => ({
      error: String(error),
    }));
    await test.info().attach(`${name} sync status`, {
      body: JSON.stringify(status, null, 2),
      contentType: "application/json",
    });
    console.log(`[two-client] ${name}: ${JSON.stringify(status)}`);
  }
}

async function openLiveDocument(page: Page) {
  const document = await openHomeFile(page, "shared.md");
  await expect(document.getByTestId("markdown-source-toggle")).toBeVisible();
  await expect(document.getByTestId("markdown-open-state")).toHaveCount(0);
  await expect(document.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "saved");
  await expect(document.getByTestId("markdown-editor")).toHaveAttribute("contenteditable", "true");
}

async function typeAtEnd(page: Page, text: string) {
  await page.getByTestId("markdown-editor").click();
  await page.keyboard.press(DOCUMENT_END);
  await page.keyboard.type(text);
  await expect(page.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "saved");
}

test("@second-desktop offers Drive and self-host on a clean installation", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Desktop | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const open = page.getByTestId("first-run-join-synced");
    await open.click();
    const panel = page.getByTestId("join-synced-workspace");
    await expect(panel.getByTestId("cloud-server-url")).toBeEditable();
    await expect(panel.getByTestId("cloud-drive-connect")).toBeEnabled();
    await expect(panel.getByTestId("join-sync-code")).toHaveCount(0);
    await test.info().attach("Connect a second desktop", {
      body: await panel.screenshot(),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(open).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@second-desktop finds an owned home after reconnect with the first computer off", async ({
  request,
}) => {
  test.setTimeout(120_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "second-desktop";
  let desktop: Desktop | null = null;
  let relay: Relay | null = null;
  try {
    // The source daemon closes after its push. Only the relay has to be online.
    relay = await seedSharedWorkspace(workspaceId, first, second);
    const { dbPath, port, baseUrl } = relay;
    const named = await request.put(`${baseUrl}/sync/workspaces/${workspaceId}/name`, {
      headers: { authorization: "Bearer test:e2e-user" },
      data: { name: "Studio" },
    });
    expect(named.ok()).toBe(true);
    const original = join(second.baseDir, "dohc", "Studio");
    await mkdir(original, { recursive: true });
    await writeFile(join(original, "draft.txt"), "Local work");
    await relay.stop();
    relay = null;
    desktop = await launchDesktopApp({ workspace: second });
    const { page } = desktop;
    await page.getByTestId("first-run-join-synced").click();
    const panel = page.getByTestId("join-synced-workspace");
    await expect(panel.getByRole("alert")).toContainText("could not load");
    await expect(panel.getByRole("button", { name: "Use a workspace code" })).toBeVisible();
    relay = await spawnSyncRelay({ dbPath, port });
    await panel.getByRole("button", { name: "Try again" }).click();
    await expect(panel.getByTestId("synced-home")).toContainText("Studio");
    await test.info().attach("Choose a synced home", {
      body: await panel.screenshot(),
      contentType: "image/png",
    });
    await panel.getByRole("button", { name: "Studio" }).click();
    await expect(panel.getByTestId("join-sync-code")).toHaveCount(0);
    await test.info().attach("Select Studio without a code", {
      body: await panel.screenshot({
        mask: [panel.getByTestId("cloud-connected-server")],
        maskColor: "#d1d5db",
      }),
      contentType: "image/png",
    });
    await expect(panel.getByTestId("join-choose-folder")).toContainText("New folder in dohc");
    await panel.getByTestId("join-workspace-start").click();
    await waitForWorkspaceReady(page);
    await waitForWorkspaceFile(page, workspaceId, "shared.md");
    expect(await readFile(join(second.baseDir, "dohc", "Studio 2", "shared.md"), "utf8")).toContain(
      "Starting together.",
    );
    expect(await readdir(original)).toEqual(["draft.txt"]);
    expect(await readFile(join(original, "draft.txt"), "utf8")).toBe("Local work");
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace: second });
    await waitForWorkspaceReady(desktop.page);
    await waitForWorkspaceFile(desktop.page, workspaceId, "shared.md");
    expect((await syncState(desktop.page, workspaceId)).conflicts.conflicts).toEqual([]);
    const listing = await request.get(`${baseUrl}/sync/account/workspaces`, {
      headers: { authorization: "Bearer test:e2e-user" },
    });
    expect(await listing.json()).toMatchObject({ workspaces: [{ workspaceId, name: "Studio" }] });
  } finally {
    await cleanupDesktopWorkspace(desktop, second);
    try {
      await relay?.stop();
    } finally {
      await first.cleanup();
    }
  }
});

test("@two-client two desktops resolve conflicting offline edits and keep the chosen text after restart", async () => {
  test.setTimeout(240_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-proof";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    expect(left.app.process().pid).not.toBe(right.app.process().pid);
    const relayPort = relay.port;
    const relayDb = relay.dbPath;
    await relay.stop();
    relay = null;
    const leftText = "Chosen text from the first desktop.\n";
    const rightText = "Offline edit from the second desktop.\n";
    async function momentCount(desktop: Desktop) {
      const moments = await readHistoryMoments(desktop.page, workspaceId, "shared.md");
      if (moments === null) throw new Error("History is unavailable.");
      return moments.length;
    }
    let beforeLeft = 0,
      beforeRight = 0;
    await expect(async () => {
      beforeLeft = await momentCount(left!);
      beforeRight = await momentCount(right!);
    }).toPass({ timeout: 30_000 });
    await writeWorkspaceFiles(first, [{ path: "shared.md", contents: leftText }]);
    await writeWorkspaceFiles(second, [{ path: "shared.md", contents: rightText }]);
    await expect(async () => {
      expect(await momentCount(left!)).toBeGreaterThan(beforeLeft);
    }).toPass({ timeout: 30_000 });
    await expect(async () => {
      expect(await momentCount(right!)).toBeGreaterThan(beforeRight);
    }).toPass({ timeout: 30_000 });
    relay = await spawnSyncRelay({ dbPath: relayDb, port: relayPort });
    let receivingRight = true;
    await expect
      .poll(
        async () => {
          if (
            (await right!.page.getByTestId("sync-status").getAttribute("data-state")) === "conflict"
          )
            return true;
          if (
            (await left!.page.getByTestId("sync-status").getAttribute("data-state")) === "conflict"
          ) {
            receivingRight = false;
            return true;
          }
          return false;
        },
        { timeout: 90_000 },
      )
      .toBe(true);
    let receiver = receivingRight ? right : left;
    const receivingWorkspace = receivingRight ? second : first;
    const incomingText = receivingRight ? leftText : rightText;
    await receiver.page.getByTestId("notice-center-toggle").click();
    await receiver.page
      .getByTestId("notice-sync-conflict")
      .getByRole("button", { name: "Review", exact: true })
      .click();
    const card = receiver.page.locator(
      '[data-testid="version-conflict"][data-conflict-path="shared.md"]',
    );
    await expect(card).toContainText(leftText.trim());
    await expect(card).toContainText(rightText.trim());
    await card.getByTestId("version-conflict-keep-incoming").click();
    await expect(receiver.page.getByTestId("conflict-review-empty")).toBeVisible();
    await receiver.page.getByTestId("conflict-review-done").click();
    await expect
      .poll(() => readFile(join(receivingWorkspace.rootPath, "shared.md"), "utf8"))
      .toBe(incomingText);
    await receiver.close();
    if (receivingRight) right = null;
    else left = null;
    receiver = await launchDesktopApp({ workspace: receivingWorkspace });
    if (receivingRight) right = receiver;
    else left = receiver;
    await openWorkspaceFromFirstRun(receiver.page, receivingWorkspace);
    await waitForWorkspaceFile(receiver.page, workspaceId, "shared.md");
    const reopened = await openHomeFile(receiver.page, "shared.md");
    await expect(reopened.getByTestId("markdown-editor")).toContainText(incomingText.trim());
    expect(await readFile(join(receivingWorkspace.rootPath, "shared.md"), "utf8")).toBe(
      incomingText,
    );
    const remaining = await receiver.page.evaluate(
      async (workspaceId) =>
        (
          window as unknown as { dohcDesktop: DohcDesktopBridge }
        ).dohcDesktop.listWorkspaceVersionConflicts({ workspaceId }),
      workspaceId,
    );
    expect(remaining.conflicts).toEqual([]);
  } finally {
    try {
      await logSyncStatus(workspaceId, [
        ["left", left],
        ["right", right],
      ]);
    } finally {
      await cleanupDesktopWorkspace(right, second);
      try {
        if (left) await left.close();
      } finally {
        try {
          await relay?.stop();
        } finally {
          await first.cleanup();
        }
      }
    }
  }
});

test("@two-client two desktops that open a document offline each show the other's edits while it stays open", async () => {
  test.setTimeout(300_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-live-document";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  const disk = (workspace: Workspace) => readFile(join(workspace.rootPath, "shared.md"), "utf8");
  const lineageClaims = (workspace: Workspace) =>
    withEngineDb(workspace.rootPath, (db) =>
      db
        .prepare("SELECT lineage_claim_id AS claim FROM ydoc_docs WHERE path = 'shared.md'")
        .all()
        .map((row) => row.claim),
    ) ?? [];
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    const relayPort = relay.port;
    const relayDb = relay.dbPath;

    await relay.stop();
    relay = null;
    await openLiveDocument(left.page);
    await openLiveDocument(right.page);
    await expect.poll(() => lineageClaims(first)).toHaveLength(1);
    await expect
      .poll(() => lineageClaims(second), { message: "both editors originate the same base" })
      .toEqual(lineageClaims(first));
    relay = await spawnSyncRelay({ dbPath: relayDb, port: relayPort });

    await typeAtEnd(left.page, " Typed on the left.");
    await expect.poll(() => disk(first)).toContain("Typed on the left.");
    await expect(right.page.getByTestId("markdown-editor")).toContainText("Typed on the left.", {
      timeout: 90_000,
    });
    await expect.poll(() => disk(second), { timeout: 90_000 }).toContain("Typed on the left.");

    await relay.stop();
    relay = null;
    await typeAtEnd(left.page, " Left offline.");
    await typeAtEnd(right.page, " Right offline.");
    await expect.poll(() => disk(first)).toContain("Left offline.");
    await expect.poll(() => disk(second)).toContain("Right offline.");
    relay = await spawnSyncRelay({ dbPath: relayDb, port: relayPort });

    const typed = ["Starting together.", "Typed on the left.", "Left offline.", "Right offline."];
    for (const desktop of [left, right]) {
      await expect
        .poll(
          async () => {
            const shown = await desktop.page.getByTestId("markdown-editor").innerText();
            return typed.every((edit) => count(shown, edit) === 1);
          },
          { timeout: 120_000 },
        )
        .toBe(true);
    }
    for (const desktop of [left, right]) await closeHomeFile(desktop.page);

    const everyEdit = ["# Shared", ...typed];
    await expect
      .poll(
        async () => {
          const [leftText, rightText] = [await disk(first), await disk(second)];
          return leftText === rightText && everyEdit.every((edit) => count(leftText, edit) === 1);
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    const merged = await disk(first);
    for (const edit of everyEdit) expect(count(merged, edit), edit).toBe(1);
    for (const [desktop, workspace] of [
      [left, first],
      [right, second],
    ] as const) {
      const files = (await readdir(workspace.rootPath)).filter((name) => name !== ".dohc");
      expect(files, "no recovered copy or conflict file beside the document").toEqual([
        "shared.md",
      ]);
      await expect
        .poll(async () => (await syncState(desktop.page, workspaceId)).sync.state)
        .toBe("synced");
      expect((await syncState(desktop.page, workspaceId)).conflicts.conflicts).toEqual([]);
    }
  } finally {
    try {
      await logSyncStatus(workspaceId, [
        ["left", left],
        ["right", right],
      ]);
    } finally {
      await cleanupDesktopWorkspace(right, second);
      try {
        if (left) await left.close();
      } finally {
        try {
          await relay?.stop();
        } finally {
          await first.cleanup();
        }
      }
    }
  }
});
