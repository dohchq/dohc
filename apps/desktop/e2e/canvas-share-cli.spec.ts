import { expect, test } from "@playwright/test";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import { holdSystemClipboard } from "./helpers/systemClipboard";
import {
  cleanupDesktopWorkspace,
  closeCanvasSyncSettings,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openCanvasSettings,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  showReceivedShares,
  widgetMenu,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const OWNER = "e2e-cli-canvas-owner";
const RECIPIENT = "e2e-cli-canvas-recipient";
const OWNER_WS = "cli-canvas-share-owner";

// The owner's agent shares a canvas from the command line: the canvas by its
// title, the person by email, one list by its id. The agent then changes the
// level, and the person's own desktop lists the canvas in Sharing at that
// level. The share ends, and the person's access follows.
test("@canvas-cutover-shares an owner's agent shares a canvas, changes its level and ends it from the CLI", async () => {
  test.setTimeout(480_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({ dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite") });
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
    await waitForCliEndpoint(ownerTemp.homeDir);
    const cli = async <V extends keyof CliResultByVerb>(...args: string[]) =>
      JSON.parse((await runDohcCli(ownerTemp, ["--json", ...args])).stdout) as CliResultByVerb[V];
    const cliRefusal = (...args: string[]) =>
      runDohcCli(ownerTemp, ["--json", ...args]).then(
        ({ stdout }) => `succeeded: ${stdout}`,
        (error: { stdout?: string }) => error.stdout || String(error),
      );
    const dataset = <T>(input: Record<string, unknown>) =>
      owner!.page.evaluate(
        async (request) =>
          (window as unknown as ApiWindow).dohcDesktop.dataset(request as never) as Promise<T>,
        { workspaceId: OWNER_WS, ...input },
      );
    const stock = async () =>
      (
        await dataset<{
          datasets: Array<{ datasetId: string; datasetPath: string; name: string }>;
        }>({ action: "list" })
      ).datasets.find((entry) => entry.name === "Stock");

    const title = await createCanvas(owner.page);
    const widget = await createCanvasList(owner.page, "Stock");
    await widgetMenu(widget, "Search and filter");
    await widget.getByRole("searchbox", { name: "Search records" }).fill("Only for the owner");
    const folder = `canvas-${await owner.page.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    const layoutPath = join(ownerTemp.rootPath, folder, "canvas.dohc.json");
    const cards = await owner.page.locator("[data-cv-id]").count();
    await expect
      .poll(async () => JSON.parse(await readFile(layoutPath, "utf8")).cards.length)
      .toBe(cards);
    await expect.poll(stock).toBeTruthy();
    const { datasetId, datasetPath } = (await stock())!;
    // The canvas, its Room and the list were only just made, and sync hasn't
    // sent them yet. Sharing sends what this computer recorded first, so the
    // person gets the list widget without the owner's search.
    await expect.poll(() => readFile(layoutPath, "utf8")).toContain("Only for the owner");
    const original = await readFile(layoutPath, "utf8");
    const shared = await cli<"shareCanvas">(
      "share",
      "canvas",
      title,
      "--to",
      `${RECIPIENT}@dohc.test`,
      "--list",
      datasetId,
    );
    const { shareId, grantId } = shared;
    expect(shared).toMatchObject({ canvas: { folder, title }, access: "view" });

    // The person reads the layout the owner had when they shared.
    const log = (await (
      await fetch(
        `${relay.baseUrl}/sync/shares/${encodeURIComponent(shareId)}/log?since=0&limit=500`,
        { headers: { authorization: `Bearer test:${RECIPIENT}` } },
      )
    ).json()) as {
      ops: Array<{ payload: { payloadAfterPath?: string; payloadAfterBlobSha256?: string } }>;
    };
    const layouts = log.ops.filter(
      (op) => op.payload.payloadAfterPath === `${folder}/canvas.dohc.json`,
    );
    const hash = layouts.at(-1)?.payload.payloadAfterBlobSha256;
    const response = await fetch(
      `${relay.baseUrl}/sync/shares/${encodeURIComponent(shareId)}/blobs/${hash}`,
      { headers: { authorization: `Bearer test:${RECIPIENT}` } },
    );
    expect(response.status).toBe(200);
    const delivered = await response.text();
    expect(createHash("sha256").update(delivered).digest("hex")).toBe(hash);
    expect(delivered).not.toContain("Only for the owner");
    expect(JSON.parse(delivered).cards.map((c: { id: string }) => c.id)).toEqual(
      JSON.parse(original).cards.map((c: { id: string }) => c.id),
    );
    expect(await readFile(layoutPath, "utf8")).toBe(original);

    // Below Edit, a list's writes are refused before the relay is asked.
    const { dataset: described } = await dataset<{
      dataset: { operations: Array<{ operationId: string; kind: string }> };
    }>({ action: "describe", datasetPath });
    const create = described.operations.find((entry) => entry.kind === "create")!.operationId;
    expect(
      await cliRefusal(
        "share",
        "canvas",
        title,
        "--to",
        `${RECIPIENT}@dohc.test`,
        "--list",
        `${datasetId}=${create}`,
      ),
    ).toContain("At View or Comment, a list can only be read.");

    const recipientLog = () =>
      fetch(`${relay!.baseUrl}/sync/shares/${encodeURIComponent(shareId)}/log?since=0&limit=1`, {
        headers: { authorization: `Bearer test:${RECIPIENT}` },
      }).then((response) => response.status);
    expect(await recipientLog()).toBe(200);
    // What the relay grants the person, as their own account reads it.
    const recipientAccess = async () => {
      const listing = (await (
        await fetch(`${relay!.baseUrl}/sync/shares`, {
          headers: { authorization: `Bearer test:${RECIPIENT}` },
        })
      ).json()) as {
        received?: Array<{ shareId: string; access: string }>;
      };
      const grant = listing.received?.find((entry) => entry.shareId === shareId);
      return grant?.access ?? "none";
    };
    expect(await recipientAccess()).toBe("view");

    // An agent you run, set up in Settings › Agents, proves who it is with
    // the secret its config carries. Its id alone is refused.
    const agents = await openCanvasSettings(owner.page);
    await agents.getByRole("button", { name: "Agents", exact: true }).click();
    await owner.page.getByTestId("agent-add").click();
    const sheet = owner.page.getByTestId("agent-add-sheet");
    await sheet.getByTestId("agent-runs-with-mcp").click();
    await sheet.getByTestId("agent-add-name").fill("Terminal");
    await sheet.getByTestId("agent-add-next").click();
    // The config shows what was copied; settings.spec checks the clipboard.
    const shown = sheet.getByTestId("mcp-config");
    const copied = await holdSystemClipboard(test.info(), async (remainingMs) => {
      await sheet.getByTestId("agent-add-config-copy").click({ timeout: remainingMs() });
      await expect(shown).toContainText(/"DOHC_AGENT_SECRET": "[a-f0-9]{64}"/, {
        timeout: remainingMs(),
      });
      return shown.innerText();
    });
    await sheet.getByTestId("agent-add-confirm").click();
    await expect(sheet).toHaveCount(0);
    await owner.page.keyboard.press("Escape");
    const { args, env } = (
      JSON.parse(copied) as {
        mcpServers: { dohc: { args: string[]; env: { DOHC_AGENT_SECRET: string } } };
      }
    ).mcpServers.dohc;
    const agentId = args[args.indexOf("--agent-id") + 1]!;
    const asAgent = (secret: Record<string, string>, ...more: string[]) =>
      runDohcCli(ownerTemp, ["--json", "--agent-id", agentId, ...more], secret);
    const agentRefusal = (...more: string[]) =>
      asAgent({}, ...more).then(
        ({ stdout }) => `succeeded: ${stdout}`,
        (error: { stdout?: string }) => error.stdout || String(error),
      );
    expect(await agentRefusal("share", "level", shareId, grantId, "edit")).toContain(
      "dohc can't confirm this is an agent you run. Reconnect this agent in Settings › Agents.",
    );
    expect(await recipientAccess()).toBe("view");

    const raised = JSON.parse(
      (await asAgent(env, "share", "level", shareId, grantId, "edit")).stdout,
    ) as CliResultByVerb["shareLevel"];
    expect(raised).toMatchObject({ grantId, access: "edit", status: "active" });
    expect(await recipientAccess()).toBe("edit");

    // The person's own desktop lists the canvas in Sharing, at the level the
    // agent set. It opens after the change, so the test waits for Sharing's
    // once-a-minute check only once, after the share ends.
    await seedWorkspaceManifest(recipientTemp, "cli-canvas-recipient-own");
    await seedWorkspaceRegistry(recipientTemp, [
      { workspaceId: "cli-canvas-recipient-own", rootPath: recipientTemp.rootPath },
    ]);
    await seedCloudCredentials(recipientTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    const page = recipient.page;
    await openWorkspaceFromFirstRun(page, recipientTemp);
    // The canvas and its Room each list as a received share; this is the canvas.
    const rows = page.getByTestId("canvas-sync-sheet").getByTestId("sharing-received-row");
    const row = rows.and(page.locator(`[data-share-id="${shareId}"]`));
    const levelShown = async () => {
      await showReceivedShares(page);
      const text = await row
        .getByTestId("sharing-row-level")
        .textContent({ timeout: 5_000 })
        .catch(() => "");
      await closeCanvasSyncSettings(page);
      return text?.toLowerCase() ?? "";
    };
    await expect.poll(levelShown, { timeout: 60_000, intervals: [2_000] }).toContain("edit");
    await showReceivedShares(page);
    await page
      .getByTestId("canvas-sync-sheet")
      .screenshot({ path: test.info().outputPath("shared-with-me.png") });
    await closeCanvasSyncSettings(page);

    // The share ends: the relay stops serving the person, and their open
    // desktop lets the canvas go when Sharing checks again, at most once a minute.
    const ended = await cli<"shareEnd">("share", "end", shareId, grantId);
    expect(ended).toMatchObject({ grantId, status: "revoked" });
    await expect.poll(recipientLog, { timeout: 30_000 }).not.toBe(200);
    await expect.poll(recipientAccess).toBe("none");
    await expect
      .poll(
        async () => {
          await showReceivedShares(page);
          // The canvas's Room ends with it.
          const active = await rows.and(page.locator('[data-status="active"]')).count();
          await closeCanvasSyncSettings(page);
          return active;
        },
        { timeout: 150_000, intervals: [5_000] },
      )
      .toBe(0);
    expect(owner.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    expect(recipient.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});
