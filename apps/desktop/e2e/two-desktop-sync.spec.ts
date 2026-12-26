import { expect, test, type Locator, type Page } from "@playwright/test";
import { createRecord, editCell, fieldCells } from "./helpers/dataCollection";
import { DOCUMENT_END } from "./helpers/keys";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openLiveDaemonWorkspace } from "./helpers/daemonSeed";
import { hardKillPid } from "./helpers/daemonKill";
import { startServerProxy } from "./helpers/selfHostOnboarding";
import { createWorkspaceEngineCapture } from "../src/workspaces/workspaceEngineCapture";
import { waitForPathMoments } from "../src/workspaces/waitForPathMoments";
import { enrollWorkspaceKeyEnvelope } from "../src/workspaces/workspaceKeyEnvelopeEnrollment";
import { readWorkspaceDataKeyForEnrollment } from "../src/workspaces/workspaceSecretEnrollmentState";
import { installWorkspaceDataKey } from "../src/workspaces/workspaceDataKey";
import { launchDesktopApp } from "./helpers/desktopApp";
import { photo } from "./helpers/largePhoto";
import { readHistoryMoments } from "./helpers/history";
import { withEngineDb } from "./helpers/engineDb";
import { dropImage, EMPTY_SKETCH, pixelsOf, savedImages, sketchReady } from "./helpers/sketch";
import { spawnSyncRelay } from "./helpers/syncRelay";
import {
  canvasWidget,
  createCanvas,
  createCanvasList,
  cleanupDesktopWorkspace,
  closeHomeFile,
  createTempWorkspace,
  closeCanvasSyncSettings,
  openCanvasSyncSettings,
  openHomeFile,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
  joinByCode,
  type WorkspaceFileWrite,
} from "./helpers/workspace";

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
type Workspace = Awaited<ReturnType<typeof createTempWorkspace>>;
type Relay = Awaited<ReturnType<typeof spawnSyncRelay>>;
const testPassphrase = "illustrated winter travel notebook";

async function seedSharedWorkspace(
  workspaceId: string,
  first: Workspace,
  second: Workspace,
  files: WorkspaceFileWrite[] = [],
): Promise<Relay> {
  const relay = await spawnSyncRelay({ dbPath: join(first.baseDir, "relay", "relay.sqlite") });
  try {
    const seedRoot = join(first.baseDir, "seed");
    await mkdir(seedRoot);
    await pushSourceFiles(workspaceId, seedRoot, relay, [
      ...files,
      { path: "shared.md", contents: "# Shared\n\nStarting together.\n" },
    ]);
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

async function pushSourceFiles(
  workspaceId: string,
  seedRoot: string,
  relay: Relay,
  files: WorkspaceFileWrite[],
) {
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
    await writeWorkspaceFiles({ rootPath: seedRoot }, files);
    for (const file of files) await waitForPathMoments(capture, file.path, 1);
    if (files.some((file) => file.path === ".env")) {
      await enrollWorkspaceKeyEnvelope({
        workspaceId,
        dataKey: await readWorkspaceDataKeyForEnrollment(source.workspace, source.sessions),
        passphrase: testPassphrase,
        transport: remote,
        installDataKey: (key) => installWorkspaceDataKey(seedRoot, key),
      });
    }
    expect((await remote.push()).pushed).toBeGreaterThan(0);
  } finally {
    try {
      await capture.stop();
    } finally {
      await source.close();
    }
  }
}

async function joinWorkspace(
  workspace: Workspace,
  workspaceId: string,
  relayUrl: string,
  env: Record<string, string> = {},
): Promise<Desktop> {
  const desktop = await launchDesktopApp({
    workspace,
    env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250", ...env },
  });
  try {
    await joinByCode(desktop.page, workspaceId, relayUrl);
    await waitForWorkspaceFile(desktop.page, workspaceId, "shared.md");
    return desktop;
  } catch (error) {
    await desktop.close();
    throw error;
  }
}

async function syncState(page: Page, workspaceId: string) {
  return page.evaluate(async (workspaceId) => {
    const api = window.dohcDesktop!;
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

// The relay keeps its database inside the first workspace's scratch folder.
// Windows cannot remove that folder while the database is open.
async function closeRelayWorkspace(first: Workspace, left: Desktop | null, relay: Relay | null) {
  try {
    await left?.close();
  } finally {
    try {
      await relay?.stop();
    } finally {
      await first.cleanup();
    }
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
    await panel.getByTestId("cloud-own-server").click();
    await expect(panel.getByTestId("cloud-server-url")).toBeEditable();
    await panel.getByTestId("cloud-use-drive").click();
    await expect(panel.getByTestId("cloud-server-url")).toHaveCount(0);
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
    relay = await seedSharedWorkspace(workspaceId, first, second, [
      { path: "order.txt", contents: "Print 24 copies.\n" },
      {
        path: "tasks/collection.yaml",
        contents: [
          "name: tasks",
          "fields:",
          "  Name: { type: text }",
          "  Status: { type: select, options: [Todo, Done] }",
          "views:",
          "  - { name: Board, kind: board, groupBy: Status }",
          "",
        ].join("\n"),
      },
      {
        path: "tasks/posters.md",
        contents:
          "---\nid: rec_apolloe2e234567abcdefgh234\nName: Print posters\nStatus: Todo\n---\n",
      },
    ]);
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
    await openLiveDocument(page);
    await expect(page.getByTestId("markdown-editor")).toContainText("Starting together.");
    await closeHomeFile(page);
    await openHomeFile(page, "order.txt");
    await expect(page.getByTestId("view-text-editor")).toContainText("Print 24 copies.");
    await closeHomeFile(page);
    await openHomeFile(page, "tasks/collection.yaml");
    await expect(
      page.locator('section[aria-label="Todo"] [role="listitem"][aria-label="Print posters"]'),
    ).toBeVisible();
    await closeHomeFile(page);
    const history = await openHomeHistory(page);
    await history.getByTestId("engine-history-search").fill("shared.md");
    const change = history
      .locator('[data-testid="engine-moment-open"][data-moment-path="shared.md"]')
      .first();
    const group = history.getByTestId("engine-moment-group-toggle");
    await expect(change.or(group).first()).toBeVisible();
    if (await group.isVisible()) await group.click();
    await change.click();
    await expect(history.getByTestId("engine-diff-lines")).toContainText("Starting together.");
    await history.getByRole("button", { name: "Close", exact: true }).click();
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

for (const interruption of [
  "lost connection",
  "process crash",
  "pause before files were protected",
] as const) {
  test(`@second-desktop finishes a download in place after a ${interruption}`, async () => {
    test.setTimeout(150_000);
    const first = await createTempWorkspace();
    const second = await createTempWorkspace();
    const workspaceId = "unfinished-home";
    const logRequests: string[] = [];
    const proxy = await startServerProxy(undefined, {
      refuse(method, path) {
        if (path.split("?")[0] === `/sync/${workspaceId}/log`) logRequests.push(method);
        return false;
      },
    });
    const signIn = (userId: string) =>
      seedCloudCredentials(second, {
        userId,
        email: `${userId}@example.test`,
        token: `test:${userId}`,
        serverUrl: proxy.origin,
        relayUrl: proxy.origin,
      });
    const registry = async () =>
      JSON.parse(await readFile(join(second.homeDir, "dohc-workspaces.json"), "utf8")) as {
        workspaces: {
          workspaceId: string;
          rootPath: string;
          joinBootstrapPending?: true;
          joinRecovery?: unknown;
        }[];
      };
    let desktop: Desktop | null = null;
    let relay: Relay | null = null;
    try {
      const protectedCopy = interruption !== "lost connection";
      const protectedFile = { path: ".env", contents: "PAPER_SIZE=A4\n" };
      relay = await seedSharedWorkspace(
        workspaceId,
        first,
        second,
        interruption === "process crash" ? [protectedFile] : [],
      );
      proxy.routeRelayTo(relay.baseUrl);
      await signIn("e2e-user");
      const pull = proxy.holdNextLogResponse(workspaceId);
      desktop = await launchDesktopApp({ workspace: second });
      await desktop.page.getByTestId("first-run-join-synced").click();
      await desktop.page.getByTestId("synced-home").click();
      await desktop.page.getByTestId("join-workspace-start").click();
      if (interruption === "process crash") {
        const passphrase = desktop.page.getByTestId("join-sync-passphrase");
        await passphrase.fill("a different notebook passphrase");
        await desktop.page.getByTestId("join-workspace-start").click();
        await expect(desktop.page.getByText(/did not unlock/)).toBeVisible();
        await expect(readdir(join(second.baseDir, "dohc"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await passphrase.fill(testPassphrase);
        await desktop.page.getByTestId("join-workspace-start").click();
      }
      expect(await pull.captured).toBe(200);
      const pending = (await registry()).workspaces;
      expect(pending).toMatchObject([
        { workspaceId, joinBootstrapPending: true, joinRecovery: expect.anything() },
      ]);
      await expect(desktop.page.getByTestId("workspace-shell")).toHaveCount(0);
      if (interruption !== "process crash") {
        await desktop.page.keyboard.press("Escape");
        await expect(desktop.page.getByTestId("join-workspace-start")).toBeDisabled();
        proxy.pause();
        await expect(desktop.page.getByText(/Download paused/)).toBeVisible({ timeout: 30_000 });
        if (protectedCopy) {
          await pushSourceFiles(workspaceId, join(first.baseDir, "seed"), relay, [protectedFile]);
        }
        proxy.resume();
      } else {
        const exited = desktop.app.waitForEvent("close");
        await hardKillPid(await desktop.app.evaluate(() => process.pid));
        await exited;
        // Flush the launcher's logs. Its normal teardown rejects a forced exit.
        await desktop.close().catch((error: unknown) => {
          if (
            !(
              error instanceof Error &&
              /^Electron exited with (?:status 1|status 137|signal SIGKILL)\.$/u.test(error.message)
            )
          )
            throw error;
        });
        desktop = null;
        pull.destroy();
        await signIn("another-user");
        desktop = await launchDesktopApp({ workspace: second });
        await expect(desktop.page.getByText(/No other synced homes/)).toBeVisible();
        await expect(desktop.page.getByTestId("workspace-shell")).toHaveCount(0);
        await expect(desktop.page.getByTestId("synced-home")).toHaveCount(0);
        await desktop.close();
        desktop = null;
        await signIn("e2e-user");
        desktop = await launchDesktopApp({ workspace: second });
        await desktop.page
          .getByTestId("synced-home")
          .filter({ hasText: "Finish download" })
          .click();
        await test.info().attach("Recover an interrupted home", {
          body: await desktop.page.getByTestId("synced-homes").screenshot(),
          contentType: "image/png",
        });
      }
      expect((await registry()).workspaces).toMatchObject(pending);
      expect(logRequests).toEqual(["GET"]);
      const finish = desktop.page.getByTestId("join-workspace-start");
      await expect(finish).toHaveText("Finish download");
      await finish.click();
      if (protectedCopy) {
        await desktop.page.getByTestId("join-sync-passphrase").fill(testPassphrase);
        await finish.click();
      }
      await waitForWorkspaceReady(desktop.page);
      await waitForWorkspaceFile(desktop.page, workspaceId, "shared.md");
      expect(logRequests[1]).toBe("GET");
      const completed = (await registry()).workspaces;
      expect(completed).toMatchObject([{ workspaceId, rootPath: pending[0]!.rootPath }]);
      expect(completed[0]).not.toHaveProperty("joinBootstrapPending");
      expect(completed[0]).not.toHaveProperty("joinRecovery");
      if (protectedCopy) {
        expect(await readFile(join(pending[0]!.rootPath, ".env"), "utf8")).toBe(
          protectedFile.contents,
        );
      }
      expect(await readdir(join(second.baseDir, "dohc"))).toHaveLength(1);
      expect(await readFile(join(pending[0]!.rootPath, "shared.md"), "utf8")).toContain(
        "Starting together.",
      );
    } finally {
      await cleanupDesktopWorkspace(desktop, second);
      await proxy.close();
      await relay?.stop();
      await first.cleanup();
    }
  });
}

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
      async (workspaceId) => window.dohcDesktop!.listWorkspaceVersionConflicts({ workspaceId }),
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
      await closeRelayWorkspace(first, left, relay);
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
    for (const desktop of [left, right]) {
      const mark = desktop.page.getByTestId("sync-status");
      await expect(mark).toHaveAttribute("data-state", "sync-failed", { timeout: 60_000 });
      await expect(mark.locator('[data-dot="synced"]')).toHaveCount(0);
      await expect(mark.locator("button")).toHaveAttribute("aria-label", /try sync again/i);
    }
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
      await expect(desktop.page.getByTestId("sync-status")).toHaveAccessibleName(
        /Files synced as of/,
      );
      await expect(desktop.page.getByTestId("owner-live-delivery-status")).toHaveAccessibleName(
        "Live editing unavailable",
      );
    }
  } finally {
    try {
      await logSyncStatus(workspaceId, [
        ["left", left],
        ["right", right],
      ]);
    } finally {
      await cleanupDesktopWorkspace(right, second);
      await closeRelayWorkspace(first, left, relay);
    }
  }
});

test("@two-client an image added to an open sketch shows on the other desktop and stays after both reopen it", async () => {
  test.setTimeout(300_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-sketch-image";
  const sketch = "plan.excalidraw";
  const red = "rgb(220, 30, 40)";
  const blue = "rgb(30, 80, 210)";
  const green = "rgb(20, 160, 70)";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  const shows = (canvas: Locator, colour: string) =>
    expect.poll(() => pixelsOf(canvas, colour), { timeout: 60_000 }).toBeGreaterThan(50);
  const drop = (canvas: Locator, colour: string, at: { x: number; y: number }) =>
    dropImage(canvas, { name: "image.png", colour, width: 160, height: 120 }, at);
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second, [
      { path: sketch, contents: EMPTY_SKETCH },
    ]);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    await waitForWorkspaceFile(left.page, workspaceId, sketch);
    await waitForWorkspaceFile(right.page, workspaceId, sketch);

    const onLeft = await sketchReady(await openHomeFile(left.page, sketch));
    // Opening a sketch starts its live copy, which sync then shares. An edit made
    // before that reaches the other desktop as a second version of the file.
    await expect
      .poll(() =>
        withEngineDb(first.rootPath, (db) =>
          db.prepare("SELECT lineage_claim_id AS claim FROM ydoc_docs WHERE path = ?").get(sketch),
        ),
      )
      .toMatchObject({ claim: expect.any(String) });
    await drop(onLeft, red, { x: 0.25, y: 0.4 });
    await shows(onLeft, red);
    // The second desktop opens the sketch once it has the first one's edit.
    await expect
      .poll(async () => (await savedImages(second.rootPath, sketch)).length, { timeout: 60_000 })
      .toBe(1);
    const onRight = await sketchReady(await openHomeFile(right.page, sketch));
    await shows(onRight, red);

    // Both have it open now, so each shows the other's image as it is added.
    await drop(onRight, blue, { x: 0.75, y: 0.6 });
    await shows(onLeft, blue);
    await drop(onLeft, green, { x: 0.5, y: 0.75 });
    await shows(onRight, green);

    for (const [desktop, workspace] of [
      [left, first],
      [right, second],
    ] as const) {
      await closeHomeFile(desktop.page);
      await expect
        .poll(async () => (await savedImages(workspace.rootPath, sketch)).length, {
          timeout: 60_000,
        })
        .toBe(3);
      const canvas = await sketchReady(await openHomeFile(desktop.page, sketch));
      for (const colour of [red, blue, green]) await shows(canvas, colour);
    }
    for (const desktop of [left, right]) {
      await expect
        .poll(
          async () => {
            const { sync, conflicts } = await syncState(desktop.page, workspaceId);
            return [sync.state, conflicts.conflicts];
          },
          { timeout: 60_000 },
        )
        .toEqual(["synced", []]);
    }
    await right.page.screenshot({ path: test.info().outputPath("other-desktop.png") });
  } finally {
    try {
      await logSyncStatus(workspaceId, [
        ["left", left],
        ["right", right],
      ]);
    } finally {
      await cleanupDesktopWorkspace(right, second);
      await closeRelayWorkspace(first, left, relay);
    }
  }
});

test("@two-client a computer the server has no room for still gets the other's changes, and sends its own once there is room", async () => {
  test.setTimeout(300_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-no-room";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  const disk = (workspace: Workspace, path = "shared.md") =>
    readFile(join(workspace.rootPath, path), "utf8").catch(() => "");
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  const settled = async (page: Page) =>
    expect
      .poll(async () => (await syncState(page, workspaceId)).sync.state, { timeout: 60_000 })
      .toBe("synced");
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    await settled(left.page);
    await settled(right.page);
    const usage = await left.page.evaluate(() => window.dohcDesktop!.readServerAccountUsage({}));
    if (usage.status !== "available") throw new Error("The server did not say what is stored.");
    const relayPort = relay.port;
    const relayDb = relay.dbPath;
    await relay.stop();
    relay = null;
    // Room for the second computer's edits, and not for the first one's file.
    relay = await spawnSyncRelay({
      dbPath: relayDb,
      port: relayPort,
      env: { DOHC_RELAY_ACCOUNT_QUOTA_BYTES: String(usage.usage.storageBytes + 200_000) },
    });
    const big = `${randomBytes(200_000).toString("hex")}\n`;
    await writeWorkspaceFiles(first, [{ path: "big.txt", contents: big }]);
    const full = left.page.getByTestId("sync-status").getByRole("button");
    await expect(full).toHaveAccessibleName("Server limit reached", { timeout: 60_000 });

    // Each computer starts the page's live document itself, and only the
    // second one's reaches the server.
    await openLiveDocument(left.page);
    await typeAtEnd(left.page, " Left with no room.");
    await openLiveDocument(right.page);
    await typeAtEnd(right.page, " Right with room.");
    await writeWorkspaceFiles(second, [{ path: "from-right.md", contents: "Sent.\n" }]);
    await expect(left.page.getByTestId("markdown-editor")).toContainText("Right with room.", {
      timeout: 90_000,
    });
    await expect.poll(() => disk(first, "from-right.md"), { timeout: 60_000 }).toBe("Sent.\n");
    await expect(left.page.getByTestId("markdown-editor")).toContainText("Left with no room.");
    await closeHomeFile(left.page);
    await openLiveDocument(left.page);
    for (const text of ["Left with no room.", "Right with room."])
      await expect(left.page.getByTestId("markdown-editor")).toContainText(text);
    await expect(full).toHaveAccessibleName("Server limit reached");
    const waiting = (await syncState(left.page, workspaceId)).sync;
    expect(waiting.syncFailure?.cause).toBe("limit-reached");
    expect(waiting.pendingChangeCount).toBeGreaterThan(0);
    expect(await disk(first, "big.txt")).toBe(big);
    expect(await disk(second, "big.txt")).toBe("");
    expect(await disk(second)).not.toContain("Left with no room.");

    await relay.stop();
    relay = null;
    relay = await spawnSyncRelay({ dbPath: relayDb, port: relayPort });
    await expect.poll(() => disk(second, "big.txt"), { timeout: 120_000 }).toBe(big);
    await expect(right.page.getByTestId("markdown-editor")).toContainText("Left with no room.", {
      timeout: 90_000,
    });
    for (const desktop of [left, right]) await closeHomeFile(desktop.page);
    const typed = ["# Shared", "Starting together.", "Left with no room.", "Right with room."];
    await expect
      .poll(
        async () => {
          const [leftText, rightText] = [await disk(first), await disk(second)];
          return leftText === rightText && typed.every((edit) => count(leftText, edit) === 1);
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    for (const desktop of [left, right]) {
      await settled(desktop.page);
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
      await closeRelayWorkspace(first, left, relay);
    }
  }
});

test("@two-client a photo over 10 MB reaches the other desktop once the server takes it", async () => {
  test.setTimeout(300_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-photo";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    const source = join(first.baseDir, "Harbour.png");
    const bytes = photo();
    await writeFile(source, bytes);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl, {
      DOHC_TEST_IMPORT_PATHS: JSON.stringify([source]),
    });
    await createCanvas(left.page);
    await left.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
    });
    await left.page.getByRole("button", { name: "Add", exact: true }).click();
    const add = left.page.getByRole("dialog", { name: "Add to canvas" });
    await add.getByRole("button", { name: "Import files" }).click();
    const here = canvasWidget(left.page, "Harbour.png");
    await expect(here.locator("img")).toBeVisible({ timeout: 60_000 });
    await add.getByRole("button", { name: "Close", exact: true }).click();
    const refused = "This server doesn’t take files over 10 MB";
    await expect(here).toContainText(refused, { timeout: 60_000 });
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    const there = right.page.locator(".cv-stage").getByRole("article");
    await expect(there.filter({ hasText: "This file isn’t on this computer" })).toContainText(
      refused,
      { timeout: 60_000 },
    );
    await left.page.screenshot({ path: test.info().outputPath("large-file-here.png") });
    await right.page.screenshot({ path: test.info().outputPath("large-file-there.png") });

    // The server starts to take large files. The next change here sends the photo too.
    const { port, dbPath } = relay;
    await relay.stop();
    relay = await spawnSyncRelay({ dbPath, port, env: { DOHC_RELAY_LARGE_FILES: "1" } });
    await writeWorkspaceFiles(first, [{ path: "Caption.txt", contents: "The harbour at six." }]);
    const received = canvasWidget(right.page, "Harbour.png");
    await expect(received.locator("img")).toBeVisible({ timeout: 120_000 });
    await expect(here.locator(".cv-file-sync")).toHaveCount(0, { timeout: 60_000 });
    await expect(received.locator(".cv-file-sync")).toHaveCount(0);
    const [path] = (await readdir(second.rootPath, { recursive: true })).filter((path) =>
      path.endsWith("Harbour.png"),
    );
    expect((await readFile(join(second.rootPath, path!))).equals(bytes)).toBe(true);
    for (const desktop of [left, right])
      expect((await syncState(desktop.page, workspaceId)).conflicts.conflicts).toEqual([]);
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

test("@two-client a reopened offline list keeps a rejected value without replacing a newer edit", async () => {
  test.setTimeout(300_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const workspaceId = "two-desktop-list-delivery";
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let relay: Relay | null = null;
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    const stockCanvas = await createCanvas(left.page);
    const list = await createCanvasList(left.page, "Stock");
    await createRecord(list, "Lantern");
    await left.page.keyboard.press("Escape");
    const names = await fieldCells(list, "Name");
    await expect(names).toHaveText(["Lantern"]);
    await expect(left.page.locator(".cv-saving")).toBeEmpty();
    await expect(left.page.getByTestId("sync-status")).toHaveAccessibleName(/Files synced as of/, {
      timeout: 60_000,
    });
    const address = await left.page.evaluate(async (workspaceId) => {
      const result = await window.dohcDesktop!.dataset({
        workspaceId,
        action: "describe",
        datasetPath: "Stock/dataset.json",
      });
      if (result.kind !== "description" || !result.copy) throw Error("Stock has no server copy");
      return {
        workspaceId,
        datasetId: result.dataset.datasetId,
        tableId: result.dataset.tables[0]!.tableId,
      };
    }, workspaceId);
    const pending = (page: Page) =>
      page.evaluate(async (address) => {
        const account = (await window.dohcDesktop!.cloudStatus({})).account?.account ?? null;
        return (await window.dohcDesktop!.readOfflineCollectionWrites({ ...address, account }))
          .writes.length;
      }, address);
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    const other = canvasWidget(right.page, "Stock");
    await expect(other).toContainText("Lantern", { timeout: 60_000 });
    const { port, dbPath } = relay;
    await relay.stop();
    relay = null;
    await expect(other).toContainText(/Offline .*changes sync when/, { timeout: 60_000 });
    await expect(list).toContainText(/Offline .*changes sync when/, { timeout: 60_000 });
    await writeWorkspaceFiles(second, [
      { path: "Restock.txt", contents: "Confirm order before Friday." },
    ]);
    const offline = right.page.getByTestId("sync-status");
    await expect(offline).toHaveAccessibleName(/try sync again/i, { timeout: 60_000 });
    await right.page
      .locator(".cv-tools")
      .screenshot({ path: test.info().outputPath("offline-files.png") });
    await editCell(list, names.first(), "Left draft");
    await expect(list).toContainText("1 change queued");
    await expect.poll(() => pending(left!.page)).toBe(1);
    // Reopen on another canvas. No mounted Stock widget can tell the shell
    // about the persisted edit until the person follows the status mark.
    await createCanvas(left.page);
    await expect(left.page.locator(".cv-saving")).toBeEmpty();
    await expect(left.page.getByTestId("sync-status").locator('[data-dot="synced"]')).toHaveCount(
      0,
    );
    await left.close();
    left = null;

    relay = await spawnSyncRelay({ dbPath, port });
    await expect(other).not.toContainText("Offline", { timeout: 60_000 });
    const otherNames = await fieldCells(other, "Name");
    await editCell(other, otherNames.first(), "Newer value");
    await expect(other.getByRole("button", { name: "Undo last edit" })).toBeEnabled({
      timeout: 60_000,
    });
    await expect(otherNames).toHaveText(["Newer value"]);
    left = await launchDesktopApp({ workspace: first });
    await waitForWorkspaceReady(left.page);
    await expect(canvasWidget(left.page, "Stock")).toHaveCount(0);
    await waitForWorkspaceFile(left.page, workspaceId, "Restock.txt");
    expect(await readFile(join(first.rootPath, "Restock.txt"), "utf8")).toBe(
      "Confirm order before Friday.",
    );
    const mark = left.page.getByTestId("sync-status");
    await expect(mark).toHaveAccessibleName(/List changes waiting/, { timeout: 60_000 });
    await expect(mark.locator('[data-dot="synced"]')).toHaveCount(0);
    await mark.getByRole("button").click();
    const reopened = left.page.getByTestId("canvas-file-modal");
    await expect(reopened).toContainText("Newer value", { timeout: 60_000 });
    await closeHomeFile(left.page);
    await expect(mark).toHaveAccessibleName(/Check list changes/, { timeout: 60_000 });
    await expect(left.page.getByTestId("owner-live-delivery-status")).toHaveAccessibleName(
      "Live editing unavailable",
    );
    await expect(mark.locator('[data-dot="synced"]')).toHaveCount(0);
    await left.page
      .locator(".cv-tools")
      .screenshot({ path: test.info().outputPath("list-rejected.png") });
    await mark.getByRole("button").click();
    await expect(left.page.getByText(/did not save a change to Stock/).first()).toBeVisible();
    await left.page.keyboard.press("Escape");
    await left.page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: stockCanvas, exact: true })
      .click();
    // Resolving this refused edit requires an explicit new edit. Nothing
    // should have retried it against the newer record in the meantime.
    const stock = canvasWidget(left.page, "Stock");
    const current = await fieldCells(stock, "Name");
    await expect(current.first().locator('[data-cell-status="refused"]')).toHaveCount(1);
    await current.first().click();
    await left.page.keyboard.press("F2");
    const editor = stock.locator("[data-cell-editor] input");
    await expect(editor).toHaveValue("Left draft");
    await editor.fill("Agreed value");
    await editor.press("Enter");
    await expect.poll(() => pending(left!.page)).toBe(0);
    await expect(otherNames).toHaveText(["Agreed value"], { timeout: 60_000 });
    await expect(mark).toHaveAccessibleName(/Files synced as of/, { timeout: 60_000 });
    await left.page
      .locator(".cv-tools")
      .screenshot({ path: test.info().outputPath("files-confirmed.png") });
  } finally {
    try {
      await cleanupDesktopWorkspace(right, second);
    } finally {
      await closeRelayWorkspace(first, left, relay);
    }
  }
});

/** Copies the workspace the server lost, opens the copy and turns sync on there. */
async function copyLostWorkspace(
  desktop: Desktop,
  shot: (name: string) => string,
  turnSyncOn = false,
) {
  const settings = await openCanvasSyncSettings(desktop.page);
  const row = settings.getByTestId("settings-row-copy-workspace");
  if (turnSyncOn) {
    await expect(row).toHaveCount(0);
    await settings.getByRole("switch", { name: "Sync this workspace" }).click();
  }
  await expect(row).toContainText("This server doesn't have this workspace", { timeout: 90_000 });
  await settings.screenshot({ path: shot("notice") });
  await row.getByRole("button", { name: "Copy…" }).click();
  const dialog = desktop.page.getByTestId("copy-workspace-dialog");
  await expect(dialog.getByTestId("copy-workspace-destination")).toBeVisible({ timeout: 60_000 });
  const before = await dialog.innerText();
  await dialog.screenshot({ path: shot("before") });
  await dialog.getByTestId("copy-workspace-confirm").click();
  const open = dialog.getByTestId("copy-workspace-open-new");
  await expect(open).toBeVisible({ timeout: 120_000 });
  const after = await dialog.innerText();
  await dialog.screenshot({ path: shot("after") });
  const opening = desktop.app.waitForEvent("window");
  await open.click();
  const page = await opening;
  await waitForWorkspaceReady(page);
  const sync = await openCanvasSyncSettings(page);
  const code = sync.getByTestId("cloud-sync-code-block");
  await expect(code).toHaveCount(0);
  await sync.getByRole("switch", { name: "Sync this workspace" }).click();
  await expect(code).toBeVisible({ timeout: 60_000 });
  await closeCanvasSyncSettings(page);
  await expect(page.getByTestId("sync-status")).toHaveAccessibleName(/Files synced as of/, {
    timeout: 90_000,
  });
  const { workspaces } = await page.evaluate(() => window.dohcDesktop!.getWorkspaceRegistry());
  return { before, after, page, workspaces };
}

test("@two-client a server that lost everything gets each computer's work back in a new workspace", async () => {
  test.setTimeout(600_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  const third = await createTempWorkspace();
  const workspaceId = "two-desktop-lost-server";
  const shot = (computer: string) => (name: string) =>
    test.info().outputPath(`${computer}-${name}.png`);
  const madeBy = (workspaces: { workspaceId: string; rootPath: string }[]) => {
    const made = workspaces.filter((workspace) => workspace.workspaceId !== workspaceId);
    expect(made).toHaveLength(1);
    return made[0]!;
  };
  let left: Desktop | null = null;
  let right: Desktop | null = null;
  let fresh: Desktop | null = null;
  let relay: Relay | null = null;
  try {
    relay = await seedSharedWorkspace(workspaceId, first, second);
    await seedCloudCredentials(third, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: "e2e-user",
      email: "studio-owner@example.test",
    });
    left = await joinWorkspace(first, workspaceId, relay.baseUrl);
    const stockCanvas = await createCanvas(left.page);
    const list = await createCanvasList(left.page, "Stock");
    await createRecord(list, "Lantern");
    await left.page.keyboard.press("Escape");
    const names = await fieldCells(list, "Name");
    await expect(names).toHaveText(["Lantern"]);
    await expect(left.page.locator(".cv-saving")).toBeEmpty();
    await expect(left.page.getByTestId("sync-status")).toHaveAccessibleName(/Files synced as of/, {
      timeout: 60_000,
    });
    right = await joinWorkspace(second, workspaceId, relay.baseUrl);
    await expect(canvasWidget(right.page, "Stock")).toContainText("Lantern", { timeout: 60_000 });

    // Each computer changes the note, and one changes a record, while the server is away.
    const { port, baseUrl } = relay;
    await relay.stop();
    relay = null;
    await expect(list).toContainText(/Offline .*changes sync when/, { timeout: 60_000 });
    await editCell(list, names.first(), "Brass lantern");
    await expect(list).toContainText("1 change queued");
    await openLiveDocument(left.page);
    await typeAtEnd(left.page, " Left offline.");
    await closeHomeFile(left.page);
    await openLiveDocument(right.page);
    await typeAtEnd(right.page, " Right offline.");
    await closeHomeFile(right.page);

    // The server comes back at its old address with none of its data.
    relay = await spawnSyncRelay({ dbPath: join(first.baseDir, "emptied", "relay.sqlite"), port });

    const leftCopy = await copyLostWorkspace(left, shot("left"));
    expect(leftCopy.before).toContain("1 canvas and 1 Collection come along.");
    expect(leftCopy.before).toMatch(/Stock: records saved .+\. 1 unsent change stays here\./);
    expect(leftCopy.after).toContain("1 canvas and 1 Collection came along.");
    const leftMade = madeBy(leftCopy.workspaces);
    // The other person took the workspace off dohc's list and opened its folder again.
    await right.page.evaluate(async (workspaceId) => {
      const api = window.dohcDesktop!;
      await api.forgetWorkspace({ workspaceId });
      const rootPath = await api.pickWorkspaceRoot();
      await api.attachWorkspaceFolder({ rootPath: rootPath! });
    }, workspaceId);
    await right.page.reload();
    await waitForWorkspaceReady(right.page);
    const rightCopy = await copyLostWorkspace(right, shot("right"), true);
    expect(rightCopy.before).toContain("1 canvas and 1 Collection come along.");
    expect(rightCopy.after).toContain("1 canvas and 1 Collection came along.");
    const rightMade = madeBy(rightCopy.workspaces);
    expect(rightMade.workspaceId).not.toBe(leftMade.workspaceId);

    // Neither computer's copy took anything from the other's, and the old folders are as they were.
    const note = (rootPath: string) => readFile(join(rootPath, "shared.md"), "utf8");
    for (const rootPath of [first.rootPath, leftMade.rootPath]) {
      expect(await note(rootPath)).toContain("Left offline.");
      expect(await note(rootPath)).not.toContain("Right offline.");
    }
    for (const rootPath of [second.rootPath, rightMade.rootPath]) {
      expect(await note(rootPath)).toContain("Right offline.");
      expect(await note(rootPath)).not.toContain("Left offline.");
    }
    await expect(canvasWidget(leftCopy.page, "Stock")).toContainText("Lantern", {
      timeout: 60_000,
    });
    await leftCopy.page.screenshot({ path: shot("left")("new-workspace") });

    // A computer that never had the work gets it from the server.
    fresh = await joinWorkspace(third, leftMade.workspaceId, baseUrl);
    expect(await note(third.rootPath)).toContain("Left offline.");
    await expect(
      fresh.page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: stockCanvas, exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    const stock = canvasWidget(fresh.page, "Stock");
    await expect(stock).toContainText("Lantern", { timeout: 60_000 });
    await expect(stock).not.toContainText("Brass lantern");
    await createRecord(stock, "Rope");
    await expect(canvasWidget(leftCopy.page, "Stock")).toContainText("Rope", { timeout: 90_000 });
    await fresh.page.screenshot({ path: shot("fresh")("joined") });

    // The old workspace still opens and saves, and only there.
    await closeCanvasSyncSettings(left.page);
    await openLiveDocument(left.page);
    await typeAtEnd(left.page, " After the copy.");
    await closeHomeFile(left.page);
    await expect.poll(() => note(first.rootPath)).toContain("After the copy.");
    expect(await note(leftMade.rootPath)).not.toContain("After the copy.");

    // The first server turns up with its data, so the old workspace syncs as it did before.
    await relay.stop();
    relay = null;
    relay = await spawnSyncRelay({ dbPath: join(first.baseDir, "relay", "relay.sqlite"), port });
    const rightSettings = await openCanvasSyncSettings(right.page);
    await rightSettings.getByRole("switch", { name: "Sync this workspace" }).click();
    await expect(rightSettings.getByTestId("cloud-sync-code-block")).toBeVisible({
      timeout: 60_000,
    });
    await closeCanvasSyncSettings(right.page);
    for (const rootPath of [first.rootPath, second.rootPath])
      for (const text of ["Left offline.", "Right offline.", "After the copy."])
        await expect.poll(() => note(rootPath), { timeout: 150_000 }).toContain(text);
    // A list that was refused while sync was off reads again when the window reopens.
    await right.page.reload();
    await waitForWorkspaceReady(right.page);
    await expect(canvasWidget(right.page, "Stock")).toContainText("Brass lantern", {
      timeout: 90_000,
    });
    expect(await note(leftMade.rootPath)).not.toContain("Right offline.");
  } finally {
    try {
      await logSyncStatus(workspaceId, [
        ["left", left],
        ["right", right],
      ]);
    } finally {
      await cleanupDesktopWorkspace(fresh, third);
      await cleanupDesktopWorkspace(right, second);
      await closeRelayWorkspace(first, left, relay);
    }
  }
});

for (const kind of ["keep-current", "keep-incoming"] as const)
  test(`@two-client one answer settles files two desktops renamed apart offline, ${kind}`, async () => {
    test.setTimeout(240_000);
    const first = await createTempWorkspace();
    const second = await createTempWorkspace();
    const workspaceId = "two-desktop-renames";
    let left: Desktop | null = null;
    let right: Desktop | null = null;
    let relay: Relay | null = null;
    const names = (side: string) => ({ "order.txt": `${side}.txt`, "shared.md": `${side}.md` });
    const contents = {
      "order.txt": "Print 24 copies.\n",
      "shared.md": "# Shared\n\nStarting together.\n",
    };
    const originals = Object.keys(contents) as (keyof typeof contents)[];
    const rows = (root: string) =>
      Object.fromEntries(
        (
          withEngineDb(root, (db) => db.prepare("SELECT path, object_id FROM snapshots").all()) ??
          []
        )
          .filter((row) => /^[^/]+\.(txt|md)$/.test(String(row.path)))
          .map((row) => [String(row.path), String(row.object_id)]),
      );
    const state = async (root: string, desktop: Desktop) => ({
      files: Object.fromEntries(
        await Promise.all(
          (await readdir(root))
            .filter((name) => /\.(txt|md)$/.test(name))
            .sort()
            .map(async (name) => [name, await readFile(join(root, name), "utf8")] as const),
        ),
      ),
      rows: rows(root),
      questions: (await syncState(desktop.page, workspaceId)).conflicts.conflicts.length,
    });
    try {
      relay = await seedSharedWorkspace(workspaceId, first, second, [
        { path: "order.txt", contents: contents["order.txt"] },
      ]);
      left = await joinWorkspace(first, workspaceId, relay.baseUrl);
      right = await joinWorkspace(second, workspaceId, relay.baseUrl);
      for (const desktop of [left, right])
        await waitForWorkspaceFile(desktop.page, workspaceId, "order.txt");
      const before = rows(first.rootPath);
      expect(rows(second.rootPath)).toEqual(before);
      const { port, dbPath } = relay;
      await relay.stop();
      relay = null;
      // Capture follows a rename once the file's last write is a few seconds old.
      await left.page.waitForTimeout(5_000);
      for (const [root, side] of [
        [first.rootPath, "left"],
        [second.rootPath, "right"],
      ] as const) {
        const renamed = names(side);
        for (const path of originals) await rename(join(root, path), join(root, renamed[path]));
        await expect
          .poll(() => rows(root), { timeout: 30_000 })
          .toMatchObject(
            Object.fromEntries(originals.map((path) => [renamed[path], before[path]])),
          );
      }

      relay = await spawnSyncRelay({ dbPath, port });
      const open = async (desktop: Desktop) =>
        (await syncState(desktop.page, workspaceId)).conflicts.conflicts;
      await expect
        .poll(async () => [(await open(left!)).length, (await open(right!)).length], {
          timeout: 60_000,
        })
        .toEqual([originals.length, originals.length]);
      for (const { conflictId } of await open(left))
        await left.page.evaluate(
          async (answer) => window.dohcDesktop!.resolveWorkspaceVersionConflict(answer),
          { workspaceId, conflictId, resolution: { kind } },
        );

      const kept = names(kind === "keep-current" ? "left" : "right");
      const settled = (text: typeof contents) => ({
        files: Object.fromEntries(originals.map((path) => [kept[path], text[path]])),
        rows: Object.fromEntries(originals.map((path) => [kept[path], before[path]])),
        questions: 0,
      });
      const bothAre = (text: typeof contents) =>
        expect(async () => {
          expect(await state(first.rootPath, left!)).toEqual(settled(text));
          expect(await state(second.rootPath, right!)).toEqual(settled(text));
        }).toPass({ timeout: 60_000 });
      await bothAre(contents);

      const edited = {
        "order.txt": `${contents["order.txt"]}From the left.\n`,
        "shared.md": `${contents["shared.md"]}\nFrom the right.\n`,
      };
      await appendFile(join(first.rootPath, kept["order.txt"]), "From the left.\n");
      await appendFile(join(second.rootPath, kept["shared.md"]), "\nFrom the right.\n");
      await bothAre(edited);
    } finally {
      try {
        await logSyncStatus(workspaceId, [
          ["left", left],
          ["right", right],
        ]);
      } finally {
        await cleanupDesktopWorkspace(right, second);
        await closeRelayWorkspace(first, left, relay);
      }
    }
  });
