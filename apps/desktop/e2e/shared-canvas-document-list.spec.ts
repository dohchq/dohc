import { expect, test } from "@playwright/test";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { editCell } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openCanvasSyncSettings,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const OWNER = "e2e-files-list-owner";
const RECIPIENT = "e2e-files-list-recipient";
const WS = "files-list-owner";
const record = (status: string, body: string) => `---\nStatus: ${status}\n---\n\n${body}\n`;

// The owner includes a list whose records are files. The sheet says which
// records go along before anything is sent. The recipient reads and changes
// them on the canvas, never sees a file beside them, and loses a record that
// leaves the list, then the list once its definition moves.
test("@canvas-cutover-shares a canvas share includes a list whose records are files, and nothing beside them", async () => {
  test.setTimeout(300_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    // A relay serves the widgets' references to a share only with a link key.
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: WS });
    await seedWorkspaceManifest(ownerTemp, WS);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    for (const [temp, user] of [
      [ownerTemp, OWNER],
      [recipientTemp, RECIPIENT],
    ] as const)
      await seedCloudCredentials(temp, {
        serverUrl: relay.baseUrl,
        relayUrl: relay.baseUrl,
        email: `${user}@dohc.test`,
        userId: user,
        token: `test:${user}`,
      });
    owner = await launchDesktopApp({ workspace: ownerTemp });
    const desk = owner.page;
    await openWorkspaceFromFirstRun(desk, ownerTemp);
    const title = await createCanvas(desk);
    const priv = {
      "Tasks/notes.txt": "Loose notes",
      "Tasks/Old/Archive.md": "Archived quote",
      "Tasks summary.md": "Summary for me",
    };
    await writeWorkspaceFiles(ownerTemp, [
      {
        path: "Tasks/collection.yaml",
        contents: "name: Tasks\nfields:\n  Status: {type: text}\n",
      },
      { path: "Tasks/Book van.md", contents: record("Open", "Ask about Friday.") },
      { path: "Tasks/Print signs.md", contents: record("Waiting", "Two sizes.") },
      ...Object.entries(priv).map(([path, contents]) => ({ path, contents })),
    ]);
    await waitForWorkspaceFile(desk, WS, "Tasks/Print signs.md");
    await placeCanvasFile(desk, "Tasks/collection.yaml");
    await placeCanvasFile(desk, "Tasks/Book van.md");

    // A second canvas brings the tab strip, whose menu opens the Share sheet.
    await createCanvas(desk);
    const tabs = desk.getByRole("navigation", { name: "Open canvases" });
    await tabs.getByRole("button", { name: title, exact: true }).click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    const sheet = desk.getByTestId("share-dialog");
    const row = sheet.getByTestId("canvas-share-collection-Tasks");
    await expect(row).toContainText("Not shared", { timeout: 30_000 });
    await sheet.getByRole("button", { name: "Include Tasks" }).click();
    await expect(row).toContainText("2 records, and any added later: Book van, Print signs");
    await sheet.getByTestId("share-access").click();
    await desk.getByTestId("share-access-edit").click();
    await expect(row).toContainText("They can add, change and delete records");
    await expect(row).toContainText("other files in Tasks stay private");
    const preview = sheet.getByRole("region", { name: "What this invitation includes" });
    const entry = (name: string) => preview.getByRole("listitem").filter({ hasText: name });
    await expect(entry("Book van")).toContainText("Comes with Tasks");
    await sheet.screenshot({ path: test.info().outputPath("include-files-list.png") });
    await sheet.getByTestId("share-email").fill(`${RECIPIENT}@dohc.test`);
    await sheet.getByTestId("share-create").click();
    await expect(sheet.getByTestId("share-invited")).toContainText(`${RECIPIENT}@dohc.test`, {
      timeout: 30_000,
    });
    const { shareId, shareCode } = await desk.evaluate(async () => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const row = (await api.listRelayShares()).granted.find(
        (entry) => entry.selector && "collections" in entry.selector,
      )!;
      const details = await api.getShareCopyDetails({ shareId: row.shareId, grantId: row.grantId });
      return {
        shareId: row.shareId,
        shareCode: details.status === "active" ? details.shareCode : "",
      };
    });
    await desk.keyboard.press("Escape");

    const ask = (path: string) =>
      fetch(`${relay!.baseUrl}/sync/shares/${encodeURIComponent(shareId)}/${path}`, {
        headers: { authorization: `Bearer test:${RECIPIENT}` },
      });
    const log = () => ask("log?since=0&limit=500&includeReferences=true").then((r) => r.text());
    const blob = (contents: string) =>
      ask(`blobs/${createHash("sha256").update(contents).digest("hex")}`).then((r) => r.status);

    recipient = await launchDesktopApp({ workspace: recipientTemp });
    const page = recipient.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(shareCode);
    await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("open-share-start").click();
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    const list = canvasWidget(page, "Tasks");
    const grid = list.getByRole("grid");
    await expect(grid).toContainText("Print signs", { timeout: 60_000 });
    await expect(canvasWidget(page, "Book van")).toContainText("Ask about Friday.");
    await expect(list.getByRole("button", { name: "Fields" })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("received-files-list.png") });

    // The recipient changes a record on the canvas, and the owner's file has it.
    await editCell(grid, grid.getByRole("gridcell").filter({ hasText: "Waiting" }), "Printed");
    await expect(grid).toContainText("Printed");
    const ownerFile = (path: string) => readFile(join(ownerTemp.rootPath, path), "utf8");
    await expect
      .poll(() => ownerFile("Tasks/Print signs.md"), { timeout: 60_000 })
      .toContain("Status: Printed");

    // The recipient's own agent reads the same records, and nothing beside them.
    await waitForCliEndpoint(recipientTemp.homeDir);
    const config = await page.evaluate(async () => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const { workspaces } = await api.getWorkspaceRegistry();
      return api.getMcpConfig({ workspaceId: workspaces.find((w) => w.shareView)!.workspaceId });
    });
    if ("unavailable" in config) throw new Error(config.message);
    const agent = await connectDesktopMcp(config);
    try {
      const read = (path: string) =>
        agent.callTool({ name: "dohc_read_document", arguments: { path } });
      expect(JSON.stringify(await read("Tasks/Book van.md"))).toContain("Ask about Friday.");
      expect((await read("Tasks/Old/Archive.md")).isError).toBe(true);
    } finally {
      await agent.close();
    }

    // Nothing beside the records is served, by name or by content.
    const served = await log();
    for (const [path, contents] of Object.entries(priv)) {
      expect(served, path).not.toContain(path);
      expect(await blob(contents), path).toBe(404);
    }

    // A record that leaves the list leaves the recipient, and its new name isn't told.
    const van = await ownerFile("Tasks/Book van.md");
    expect(await blob(van)).toBe(200);
    await mkdir(join(ownerTemp.rootPath, "Private"), { recursive: true });
    await rename(
      join(ownerTemp.rootPath, "Tasks/Book van.md"),
      join(ownerTemp.rootPath, "Private/Van plan.md"),
    );
    await expect.poll(() => blob(van), { timeout: 60_000 }).toBe(404);
    expect(await log()).not.toContain("Van plan");
    const refresh = () => page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect
      .poll(
        async () => {
          await refresh();
          return grid.textContent();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .not.toContain("Book van");
    await expect(grid).toContainText("Print signs");

    // Once the list's definition moves, the list is no longer shared, and the owner's Sharing says so.
    const signs = await ownerFile("Tasks/Print signs.md");
    expect(await blob(signs)).toBe(200);
    const lists = async () => {
      const sharing = await openCanvasSyncSettings(desk);
      await sharing.getByTestId("canvas-sharing-tab").click();
      return sharing.getByTestId("sharing-person-lists");
    };
    await expect(await lists()).toHaveText("Includes Tasks", { timeout: 30_000 });
    await rename(
      join(ownerTemp.rootPath, "Tasks/collection.yaml"),
      join(ownerTemp.rootPath, "Private/collection.yaml"),
    );
    await expect.poll(() => blob(signs), { timeout: 60_000 }).toBe(404);
    await expect(await lists()).toHaveText("Tasks moved or deleted, no longer shared", {
      timeout: 90_000,
    });
    await desk
      .getByTestId("canvas-sync-sheet")
      .screenshot({ path: test.info().outputPath("ended-files-list.png") });
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});
