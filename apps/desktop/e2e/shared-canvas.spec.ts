import { expect, test } from "@playwright/test";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { parseCliResult, type CliResultByVerb } from "@dohc/cli/protocol";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { editCell } from "./helpers/dataCollection";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace, relayJson } from "./helpers/relayPeer";
import { relayAdoptedIdentity, spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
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
type Described = {
  dataset: {
    datasetId: string;
    revision: number;
    revisionSha256: string;
    tables: Array<{ fields: Array<{ fieldId: string; name: string }> }>;
    operations: Array<{ operationId: string; kind: string }>;
  };
};
const OWNER = "e2e-canvas-owner";
const RECIPIENT = "e2e-canvas-recipient";
const EDITOR = "e2e-canvas-editor";
const OWNER_WS = "shared-canvas-owner";

// The owner shares one canvas folder by name and grants the recipient one of
// its two lists. The recipient opens it in the isolated shared view and sees
// the canvas as the owner arranged it: the page, the granted list, whose
// records they can change, and placeholders for the other list and the Room,
// with nothing to rearrange.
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
    // New widgets cascade, so Stock, placed last, sits above Prices.
    await createCanvasList(owner.page, "Prices");
    await createCanvasList(owner.page, "Stock");
    const dataset = <T>(input: Record<string, unknown>) =>
      owner!.page.evaluate(
        async (request) =>
          (window as unknown as ApiWindow).dohcDesktop.dataset(request as never) as Promise<T>,
        { workspaceId: OWNER_WS, ...input },
      );
    // Each list keeps its Collection in the Library, outside the shared folder.
    const pathOf = async (name: string) =>
      (
        await dataset<{ datasets: Array<{ datasetPath: string; name: string }> }>({
          action: "list",
        })
      ).datasets.find((entry) => entry.name === name)?.datasetPath;
    const seeded = async (name: string, value: string) => {
      await expect.poll(() => pathOf(name), { timeout: 30_000 }).toBeTruthy();
      const datasetPath = (await pathOf(name))!;
      expect(datasetPath.startsWith(folder)).toBe(false);
      const { dataset: described } = await dataset<Described>({ action: "describe", datasetPath });
      const op = (kind: string) => described.operations.find((entry) => entry.kind === kind)!;
      const pinned = {
        datasetPath,
        revision: described.revision,
        revisionSha256: described.revisionSha256,
      };
      const field = described.tables[0]!.fields.find((entry) => entry.name === "Name")!.fieldId;
      await dataset({
        action: "invoke",
        ...pinned,
        operationId: op("create").operationId,
        input: { values: { [field]: value } },
        idempotencyKey: `seed-${name}`,
      });
      return { ...pinned, datasetId: described.datasetId, op };
    };
    const stock = await seeded("Stock", "Lanterns");
    const prices = await seeded("Prices", "Secret price");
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
    // The owner grants the recipient reading and changing Stock's records.
    // Prices gets no grant.
    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as typeof import("node:sqlite");
    const db = new DatabaseSync(relay.dbPath, { readOnly: true });
    const { grant_id: grantId } = db
      .prepare(
        "SELECT grant_id FROM sync_relay_share_grants WHERE share_id = ? AND status = 'active' AND (principal_user_id = ? OR principal_email = ?)",
      )
      .get(shared.shareId, RECIPIENT, `${RECIPIENT}@dohc.test`) as { grant_id: string };
    db.close();
    await dataset({
      action: "setGrant",
      datasetPath: stock.datasetPath,
      grantId,
      grant: {
        revision: stock.revision,
        revisionSha256: stock.revisionSha256,
        operationIds: [stock.op("read").operationId, stock.op("edit").operationId],
        discover: true,
      },
    });
    // The owner pushes on its own cadence. Wait until the share serves the
    // layout and the references of the page and the granted list, so the
    // recipient's first pull has them. Prices' reference is never served.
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
            workReferences.some((mapping) => mapping.reference === reference) &&
            workReferences.length === 2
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
    // The granted list shows its records, and the recipient changes one. The
    // owner's Collection has the change.
    const list = canvasWidget(page, "Stock");
    const grid = list.getByRole("grid");
    await expect(grid).toContainText("Lanterns", { timeout: 60_000 });
    await editCell(
      grid,
      grid.getByRole("gridcell").filter({ hasText: "Lanterns" }),
      "Paper lanterns",
    );
    await expect(list).toContainText("Paper lanterns");
    const readStock = () =>
      dataset({
        action: "invoke",
        datasetPath: stock.datasetPath,
        revision: stock.revision,
        revisionSha256: stock.revisionSha256,
        operationId: stock.op("read").operationId,
        input: { limit: 10 },
        idempotencyKey: `read-stock-${Date.now()}`,
      }).then((answer) => JSON.stringify(answer));
    await expect.poll(readStock, { timeout: 30_000 }).toContain("Paper lanterns");
    // The list without a grant says it isn't in this share, and no request
    // from the recipient reads its records.
    await expect(canvasWidget(page, "Not shared")).toContainText("isn't part of this share");
    await expect(page.getByText("Secret price")).toHaveCount(0);
    const received = await page.evaluate(async () => {
      const registry = await (window as unknown as ApiWindow).dohcDesktop.getWorkspaceRegistry();
      return registry.workspaces.find((entry) => entry.shareView)!.workspaceId;
    });
    const asRecipient = (input: Record<string, unknown>) =>
      page.evaluate(
        (request) =>
          (window as unknown as ApiWindow).dohcDesktop
            .dataset(request as never)
            .then((answer) => JSON.stringify(answer))
            .catch((error: unknown) => `rejected: ${String(error)}`),
        { workspaceId: received, datasetId: prices.datasetId, ...input },
      );
    const tries = [
      await asRecipient({ action: "describe" }),
      await asRecipient({
        action: "invoke",
        revision: prices.revision,
        revisionSha256: prices.revisionSha256,
        operationId: prices.op("read").operationId,
        input: { limit: 10 },
        idempotencyKey: "read-prices",
      }),
    ];
    for (const answer of tries) {
      expect(answer).not.toContain("Secret price");
      expect(answer).not.toContain('"kind":"description"');
      expect(answer).not.toContain('"kind":"invoked"');
    }
    // The owner's own home never answers a request by id.
    expect(
      await owner.page.evaluate(
        (request) =>
          (window as unknown as ApiWindow).dohcDesktop
            .dataset(request as never)
            .then(() => "answered")
            .catch((error: unknown) => String(error)),
        { workspaceId: OWNER_WS, datasetId: stock.datasetId, action: "describe" as const },
      ),
    ).toContain("dataset.json path");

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

    const config = await page.evaluate(
      (workspaceId) => (window as unknown as ApiWindow).dohcDesktop.getMcpConfig({ workspaceId }),
      received,
    );
    if ("unavailable" in config) throw new Error(config.message);
    expect(config.args.slice(-2)).toEqual(["--share-access", "edit"]);
    const agent = await connectDesktopMcp(config);
    const call = (name: string, input: Record<string, unknown> = {}) =>
      agent.callTool({ name, arguments: input });
    const recipientCli = (...args: string[]) =>
      runDohcCli({ homeDir: config.home, rootPath: config.workspacePath }, ["--json", ...args]);
    try {
      const tools = (await agent.listTools()).tools.map((tool) => tool.name);
      expect(tools).not.toContain("dohc_place_widget");
      expect(tools).not.toContain("dohc_share_canvas");
      const listed = await call("dohc_list_canvases");
      expect(listed.isError, JSON.stringify(listed.content)).not.toBe(true);
      expect(listed.structuredContent).toMatchObject({
        canvases: [{ title, folder, widgetCount: 2 }],
      });
      const read = await call("dohc_read_canvas", { canvas: folder });
      expect(read.structuredContent).toMatchObject({
        folder,
        title,
        references: expect.arrayContaining([reference]),
      });
      const { references } = parseCliResult("canvasRead", read.structuredContent);
      expect(references).toHaveLength(2);
      const resolved = await call("dohc_links_work", { references });
      expect(parseCliResult("linksWork", resolved.structuredContent).links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reference, open: { to: "file", path: pagePath } }),
          expect.objectContaining({
            open: { to: "data", datasetId: stock.datasetId, tableId: expect.any(String) },
          }),
        ]),
      );
      expect(JSON.stringify(resolved)).not.toContain(prices.datasetId);
      expect(JSON.parse((await recipientCli("canvas", "show")).stdout)).toEqual({
        ...parseCliResult("canvasRead", read.structuredContent),
        schemaVersion: expect.any(Number),
      });
      await expect(recipientCli("canvas", "place", "--", reference)).rejects.toThrow(/read-only/);
      await cli("share", "end", shared.shareId, grantId);
      expect((await call("dohc_read_canvas")).isError).toBe(true);
      expect((await call("dohc_list_canvases")).isError).toBe(true);
      expect((await call("dohc_links_work", { references })).isError).toBe(true);
      await expect(recipientCli("canvas", "show")).rejects.toThrow();
    } finally {
      await agent.close();
    }
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});

// From an empty home, the owner opens Share canvas… from the canvas's tab and
// shares it with one of its two lists at View, in one click. The recipient
// sees the canvas by its title, the included list's rows, and the other list
// as not shared. The owner raises that share to Edit in the same sheet, then
// invites a second person at Edit with the list's edit action, who changes a
// row the owner then reads.
test("@canvas-cutover-shares Share canvas… shares the canvas with one included list, then Edit", async () => {
  test.setTimeout(300_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  const editorTemp = await createTempWorkspace();
  const ws = "share-sheet-owner";
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  let editor: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: ws });
    await seedWorkspaceManifest(ownerTemp, ws);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: ws,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    for (const [temp, user] of [
      [ownerTemp, OWNER],
      [recipientTemp, RECIPIENT],
      [editorTemp, EDITOR],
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
    const folder = `canvas-${await desk.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    await createCanvasList(desk, "Prices");
    await createCanvasList(desk, "Stock");
    const dataset = <T>(input: Record<string, unknown>) =>
      desk.evaluate(
        async (request) =>
          (window as unknown as ApiWindow).dohcDesktop.dataset(request as never) as Promise<T>,
        { workspaceId: ws, ...input },
      );
    const seeded = async (name: string, value: string) => {
      const pathOf = async () =>
        (
          await dataset<{ datasets: Array<{ datasetPath: string; name: string }> }>({
            action: "list",
          })
        ).datasets.find((entry) => entry.name === name)?.datasetPath;
      await expect.poll(pathOf, { timeout: 30_000 }).toBeTruthy();
      const datasetPath = (await pathOf())!;
      const { dataset: described } = await dataset<Described>({ action: "describe", datasetPath });
      const op = (kind: string) => described.operations.find((entry) => entry.kind === kind)!;
      const pinned = {
        datasetPath,
        revision: described.revision,
        revisionSha256: described.revisionSha256,
      };
      const field = described.tables[0]!.fields.find((entry) => entry.name === "Name")!.fieldId;
      await dataset({
        action: "invoke",
        ...pinned,
        operationId: op("create").operationId,
        input: { values: { [field]: value } },
        idempotencyKey: `seed-${name}`,
      });
      return { ...pinned, datasetId: described.datasetId, op };
    };
    const stock = await seeded("Stock", "Lanterns");
    const prices = await seeded("Prices", "Secret price");

    // A second canvas brings the tab strip. The first canvas's tab menu opens its Share sheet,
    // which lists both lists and shares neither until the owner includes one.
    await createCanvas(desk);
    const tabs = desk.getByRole("navigation", { name: "Open canvases" });
    await tabs.getByRole("button", { name: title, exact: true }).click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    const sheet = desk.getByTestId("share-dialog");
    await expect(sheet.getByRole("heading", { name: `Share ${title}` })).toBeVisible();
    const pricesRow = sheet.getByTestId(`canvas-share-list-${prices.datasetId}`);
    const stockRow = sheet.getByTestId(`canvas-share-list-${stock.datasetId}`);
    await expect(pricesRow).toContainText("Not shared", { timeout: 30_000 });
    await sheet.getByRole("button", { name: "Include Stock" }).click();
    await expect(stockRow).not.toContainText("Not shared");
    // One click shares, at View.
    await sheet.getByTestId("share-email").fill(`${RECIPIENT}@dohc.test`);
    await sheet.getByTestId("share-create").click();
    await expect(sheet.getByTestId("share-invited")).toContainText(`${RECIPIENT}@dohc.test`, {
      timeout: 30_000,
    });
    await expect(sheet.getByTestId("share-automation-warning")).toHaveCount(0);
    const level = sheet.locator('[data-testid^="share-person-access-"]').first();
    await expect(level).toContainText("Can view");

    const grantFor = (user: string) =>
      desk.evaluate(
        async ({ path, user }) => {
          const api = (window as unknown as ApiWindow).dohcDesktop;
          const row = (await api.listRelayShares()).granted.find(
            (entry) =>
              entry.revokedAtMs === null &&
              entry.recipientUserId === user &&
              JSON.stringify(entry.selector) === JSON.stringify({ paths: [path], versionId: null }),
          )!;
          const details = await api.getShareCopyDetails({
            shareId: row.shareId,
            grantId: row.grantId,
          });
          return {
            shareId: row.shareId,
            grantId: row.grantId,
            shareCode: details.status === "active" ? details.shareCode : "",
            subjectName: row.subjectName,
          };
        },
        { path: folder, user },
      );
    const shared = await grantFor(RECIPIENT);
    expect(shared.subjectName).toBe(title);
    // Wait until a share serves the layout and Stock's reference, so the
    // recipient's first pull has them. Prices' reference is never served.
    const served = (shareId: string, user: string) =>
      expect
        .poll(
          async () => {
            const log = await fetch(
              `${relay!.baseUrl}/sync/shares/${encodeURIComponent(shareId)}/log?since=0&limit=500&includeReferences=true`,
              { headers: { authorization: `Bearer test:${user}` } },
            );
            if (log.status !== 200) return `status:${log.status}`;
            const { ops, workReferences = [] } = (await log.json()) as {
              ops: Array<{ payload: { path?: string; payloadAfterPath?: string } }>;
              workReferences?: unknown[];
            };
            const paths = new Set(ops.map((op) => op.payload.payloadAfterPath ?? op.payload.path));
            return paths.has(`${folder}/canvas.dohc.json`) && workReferences.length === 1
              ? "served"
              : "";
          },
          { timeout: 90_000, intervals: [1_000] },
        )
        .toBe("served");
    await served(shared.shareId, RECIPIENT);

    const openShare = async (app: LaunchedDesktopApp, shareCode: string) => {
      const page = app.page;
      await page.getByTestId("first-run-open-share").click();
      await page.getByTestId("open-share-code").fill(shareCode);
      await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
      await page.getByTestId("open-share-start").click();
      await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute(
        "data-ready",
        "true",
        { timeout: 60_000 },
      );
      await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible({
        timeout: 60_000,
      });
      const list = canvasWidget(page, "Stock");
      await expect(list.getByRole("grid")).toContainText("Lanterns", { timeout: 60_000 });
      await expect(canvasWidget(page, "Not shared")).toContainText("isn't part of this share");
      await expect(page.getByText("Secret price")).toHaveCount(0);
      return list;
    };
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    await openShare(recipient, shared.shareCode);

    // The owner raises the share to Edit in the sheet, in one click.
    await level.click();
    await desk.getByTestId(`share-person-access-${shared.grantId}-edit`).click();
    await expect(level).toContainText("Can edit", { timeout: 30_000 });
    await expect(sheet.getByTestId("share-automation-warning")).toHaveCount(0);
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    recipient = null;

    // A second person is invited at Edit with Stock's edit action, through the sheet alone.
    await sheet.getByTestId("share-email").fill(`${EDITOR}@dohc.test`);
    await sheet.getByTestId("share-access").click();
    await desk.getByTestId("share-access-edit").click();
    await sheet.getByRole("button", { name: "Include Stock" }).click();
    await stockRow.getByRole("checkbox", { name: /^Edit record/ }).check();
    await sheet.getByTestId("share-create").click();
    await expect(sheet.getByTestId("share-invited")).toContainText(`${EDITOR}@dohc.test`, {
      timeout: 30_000,
    });
    await expect(sheet.getByTestId("share-automation-warning")).toHaveCount(0);
    const editing = await grantFor(EDITOR);
    await served(editing.shareId, EDITOR);

    editor = await launchDesktopApp({ workspace: editorTemp });
    const list = await openShare(editor, editing.shareCode);
    const grid = list.getByRole("grid");
    const readStock = () =>
      dataset({
        action: "invoke",
        datasetPath: stock.datasetPath,
        revision: stock.revision,
        revisionSha256: stock.revisionSha256,
        operationId: stock.op("read").operationId,
        input: { limit: 10 },
        idempotencyKey: `read-stock-${Date.now()}`,
      }).then((answer) => JSON.stringify(answer));
    const editorInput = grid.locator("[data-cell-editor] input");
    await expect
      .poll(
        async () => {
          await grid.getByRole("gridcell").filter({ hasText: "Lanterns" }).click();
          await editor!.page.keyboard.press("F2");
          return editorInput.count();
        },
        { timeout: 60_000, intervals: [1_000] },
      )
      .toBe(1);
    await editorInput.fill("Paper lanterns");
    await editorInput.press("Enter");
    await expect(list).toContainText("Paper lanterns");
    await expect.poll(readStock, { timeout: 30_000 }).toContain("Paper lanterns");
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(editor, editorTemp);
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});

// A list inside a shared canvas stays the owner's: the share leaves its
// folder out (ADR 0023), so a teammate with Edit on the canvas can't change
// Stock's automations, and the owner's computer keeps Stock's webhook step
// running. An ordinary list shared at Edit is the control: its step stops.
// The relay tests prove the webhook then reaches its destination.
test("@canvas-cutover-shares a webhook on a list inside a canvas shared at Edit keeps running", async () => {
  test.setTimeout(300_000);
  const ownerTemp = await createTempWorkspace();
  const ws = "canvas-webhook-owner";
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: ws });
    await seedWorkspaceManifest(ownerTemp, ws);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: ws,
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
    const desk = owner.page;
    await openWorkspaceFromFirstRun(desk, ownerTemp);
    await createCanvas(desk);
    const folder = `canvas-${await desk.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    const stock = `${folder}/Stock`;
    const orders = "Orders";
    const list = (path: string, name: string, host: string) => [
      {
        path: `${path}/collection.yaml`,
        contents: `name: ${name}\nfields:\n  Title: {type: text}\n`,
      },
      {
        path: `${path}/automations.yaml`,
        contents: `version: 1
automations:
  - id: tell-${host}
    name: Tell the ${host}
    when: record-added
    do:
      - http: https://${host}.example.test/new
        body:
          record: '=record.id'
`,
      },
    ];
    await writeWorkspaceFiles(ownerTemp, [
      ...list(stock, "Stock", "shop"),
      ...list(orders, "Orders", "warehouse"),
    ]);
    // The server learns Stock is a canvas list once it has the synced files.
    await expect
      .poll(
        async () => {
          const query = new URLSearchParams({
            since: "0",
            limit: "1000",
            ...relayAdoptedIdentity(relay!.dbPath, ws),
          });
          const log = await relayJson(relay!.baseUrl, `test:${OWNER}`, `/sync/${ws}/log?${query}`);
          return (
            log.status === 200 &&
            [stock, orders].every((path) => log.body.includes(`${path}/automations.yaml`))
          );
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    const api = <T>(method: string, input: Record<string, unknown>) =>
      desk.evaluate(
        async ({ method, input }) =>
          (
            (window as unknown as ApiWindow).dohcDesktop as unknown as Record<
              string,
              (payload: unknown) => Promise<unknown>
            >
          )[method]!(input) as Promise<T>,
        { method, input: { workspaceId: ws, ...input } },
      );
    type Step = { automationId: string; definitionHash: string; step: string; seq: number };
    type Holds = {
      holds: Array<Step & { action: string; collectionPath: string }>;
      stops: Array<{ collectionPath: string }>;
    };
    const holds = () => api<Holds>("listAutomationHolds", {});
    // A first record in each list raises its new webhook step's notice, and
    // the owner allows both there.
    for (const path of [stock, orders])
      await api("createCollectionRecord", { collectionPath: path, name: "Opening" });
    await expect
      .poll(async () => (await holds()).holds.map((held) => held.collectionPath).sort(), {
        timeout: 60_000,
      })
      .toEqual([orders, stock].sort());
    // A reach check that read the approvals before an Allow can hold the
    // step again, so the owner allows whatever is held until nothing is.
    const allowHeld = async () => {
      for (const { automationId, definitionHash, step, seq } of (await holds()).holds)
        await api("confirmCollectionAutomationStep", {
          automationId,
          definitionHash,
          step,
          seq,
          onServer: false,
        });
    };

    // The Share sheet's check for an Edit share of the canvas and of Orders
    // names only Orders' step. It skips a held or stopped step, so it counts
    // only while both run. Naming Orders shows it read the owner's roster.
    const stopped = (paths: string[]) =>
      api<{ stops: Array<{ collectionPath: string }> }>("automationShareImpact", {
        recipientEmail: `${RECIPIENT}@dohc.test`,
        paths,
        access: "edit",
      }).then(({ stops }) => stops.map((stop) => stop.collectionPath));
    await expect
      .poll(
        async () => {
          await allowHeld();
          const before = await holds();
          const preview = await stopped([folder, orders]);
          const after = await holds();
          return {
            preview,
            waiting: [...before.holds, ...before.stops, ...after.holds, ...after.stops].length,
          };
        },
        { timeout: 90_000, intervals: [2_000] },
      )
      .toEqual({ preview: [orders], waiting: 0 });

    // A teammate holds Edit on the canvas, without Stock, and another on Orders.
    await api("createRelayShare", {
      recipientEmail: `${RECIPIENT}@dohc.test`,
      paths: [folder],
      access: "edit",
    });
    await api("createRelayShare", {
      recipientEmail: `${EDITOR}@dohc.test`,
      paths: [orders],
      access: "edit",
    });
    // The owner's computer saves both grants and the canvas lists the server named.
    const roster = async () => {
      const directory = join(ownerTemp.homeDir, "share-rosters");
      const [name] = await readdir(directory).catch(() => []);
      if (!name) return null;
      const listed = JSON.parse(await readFile(join(directory, name), "utf8")) as {
        grants: Array<{ selector: { paths?: string[] }; access: string }> | null;
        canvasListFolders?: string[];
      };
      return {
        grants: listed.grants?.map((grant) => `${grant.selector.paths} ${grant.access}`).sort(),
        canvasListFolders: listed.canvasListFolders,
      };
    };
    await expect
      .poll(roster, { timeout: 60_000 })
      .toEqual({ grants: [`${folder} edit`, `${orders} edit`].sort(), canvasListFolders: [stock] });
    // Checked against that roster, Orders' webhook step stops and Stock's
    // keeps running, with no notice for it.
    await expect
      .poll(
        async () => {
          const { holds: held, stops } = await holds();
          return {
            held: held.map((hold) => hold.collectionPath),
            stopped: stops.map((stop) => stop.collectionPath),
          };
        },
        { timeout: 60_000 },
      )
      .toEqual({ held: [], stopped: [orders] });
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});
