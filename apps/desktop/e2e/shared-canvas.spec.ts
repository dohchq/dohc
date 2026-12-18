import { expect, test } from "@playwright/test";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const OWNER = "e2e-canvas-owner";
const RECIPIENT = "e2e-canvas-recipient";
const OWNER_WS = "shared-canvas-owner";

// The owner shares one canvas folder by name. The recipient opens it in the
// isolated shared view and sees the canvas as the owner arranged it: the page,
// and placeholders for the list and the Room, with nothing to rearrange.
test("@canvas-cutover-shares a received canvas shows its widgets in the shared view, read-only in arrangement", async () => {
  test.setTimeout(300_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    // A relay serves the widgets' references to a share only with a link key, as a deployed one does.
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({
      baseUrl: relay.baseUrl,
      token: `test:${OWNER}`,
      workspaceId: OWNER_WS,
    });
    await seedWorkspaceManifest(ownerTemp, OWNER_WS);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: OWNER_WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(ownerTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${OWNER}@dohc.test`,
      userId: OWNER,
      token: `test:${OWNER}`,
    });

    owner = await launchDesktopApp({ workspace: ownerTemp });
    await openWorkspaceFromFirstRun(owner.page, ownerTemp);
    const title = await createCanvas(owner.page);
    const id = await owner.page
      .locator("[data-current-canvas]")
      .getAttribute("data-current-canvas");
    const folder = `canvas-${id}`;
    const pagePath = `${folder}/Plan.md`;
    await createCanvasList(owner.page, "Stock");
    await writeWorkspaceFiles(ownerTemp, [
      { path: pagePath, contents: "# Plan\n\nBring the float to the fair.\n" },
    ]);
    await waitForWorkspaceFile(owner.page, OWNER_WS, pagePath);
    await waitForCliEndpoint(ownerTemp.homeDir);
    const cli = async <V extends keyof CliResultByVerb>(
      ...args: string[]
    ): Promise<CliResultByVerb[V]> =>
      JSON.parse((await runDohcCli(ownerTemp, ["--json", ...args])).stdout);
    // The file list can show the page before the engine tracks it, so link once it does.
    let reference = "";
    await expect
      .poll(
        async () => {
          reference =
            (await cli<"link">("chat", "link", "--path", pagePath).catch(() => null))?.reference ??
            "";
          return reference;
        },
        { timeout: 30_000, intervals: [500] },
      )
      .not.toBe("");
    expect((await cli<"canvasPlace">("canvas", "place", "--", reference)).status).toBe("placed");
    await expect(canvasWidget(owner.page, "Plan")).toContainText("Bring the float to the fair.");

    const shared = await owner.page.evaluate(
      async (input) => (window as unknown as ApiWindow).dohcDesktop.createRelayShare(input),
      {
        workspaceId: OWNER_WS,
        recipientEmail: `${RECIPIENT}@dohc.test`,
        paths: [folder],
        access: "edit" as const,
      },
    );
    // The owner pushes on its own cadence. Wait until the share serves the
    // layout that holds the page widget and the page's reference, so the
    // recipient's first pull has both.
    await expect
      .poll(
        async () => {
          const log = await fetch(
            `${relay!.baseUrl}/sync/shares/${encodeURIComponent(shared.shareId)}/log?since=0&limit=500&includeReferences=true`,
            { headers: { authorization: `Bearer test:${RECIPIENT}` } },
          );
          if (log.status !== 200) return `status:${log.status}`;
          const { ops, workReferences = [] } = (await log.json()) as {
            ops: Array<{ payload: { path?: string; payloadAfterPath?: string } }>;
            workReferences?: Array<{ reference: string }>;
          };
          const paths = new Set(ops.map((op) => op.payload.payloadAfterPath ?? op.payload.path));
          return paths.has(pagePath) &&
            paths.has(`${folder}/canvas.dohc.json`) &&
            workReferences.some((mapping) => mapping.reference === reference)
            ? "served"
            : "";
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe("served");

    await seedCloudCredentials(recipientTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    const page = recipient.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(shared.shareCode);
    await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("open-share-start").click();
    const view = page.getByTestId("shared-workspace-view");
    await expect(view).toHaveAttribute("data-ready", "true", { timeout: 60_000 });
    await expect(page.locator(".cv-shell")).toHaveCount(0);

    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible({
      timeout: 60_000,
    });
    const plan = canvasWidget(page, "Plan");
    await expect(plan).toContainText("Bring the float to the fair.", { timeout: 60_000 });
    await expect(canvasWidget(page, "Room")).toContainText("isn't available in shared canvases");
    // Lists reach a shared canvas later. Its widget says the list isn't in this share.
    await expect(canvasWidget(page, "Not shared")).toContainText("isn't part of this share");

    // Nothing rearranges the owner's canvas: no resize edges, and the widget
    // menu has no Remove or Reset size.
    await expect(page.locator(".cv-edge")).toHaveCount(0);
    await plan.getByRole("button", { name: "Widget settings", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Zoom to widget" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Remove from canvas" })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Reset size" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(
      page
        .getByRole("navigation", { name: "Shared files" })
        .getByRole("button", { name: pagePath, exact: true }),
    ).toBeVisible();
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});
