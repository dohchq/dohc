import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace, relayJson } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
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

test("a canvas owner includes, updates and removes one Library app for one person", async ({}, info) => {
  test.setTimeout(360_000);
  const workspace = await createTempWorkspace();
  const received = await createTempWorkspace();
  let recipient: LaunchedDesktopApp | null = null;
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
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150" } });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const title = await createCanvas(page);
    await createCanvasList(page, "Stock");
    const dataset = <T>(input: Record<string, unknown>) =>
      page.evaluate(
        async (request) =>
          (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.dataset(
            request as never,
          ) as Promise<T>,
        { workspaceId, ...input },
      );
    const pathOfStock = async () =>
      (
        await dataset<{ datasets: { datasetPath: string; name: string }[] }>({
          action: "list",
        })
      ).datasets.find((entry) => entry.name === "Stock")?.datasetPath;
    await expect.poll(pathOfStock, { timeout: 30_000 }).toBeTruthy();
    const datasetPath = (await pathOfStock())!;
    const { dataset: stock } = await dataset<{
      dataset: {
        revision: number;
        revisionSha256: string;
        operations: { name: string; kind: string; operationId: string }[];
        tables: { fields: { name: string; fieldId: string }[] }[];
      };
    }>({ action: "describe", datasetPath });
    const read = stock.operations.find((op) => op.kind === "read")!;
    const field = stock.tables[0]!.fields.find((field) => field.name === "Name")!.fieldId;
    await dataset({
      action: "invoke",
      datasetPath,
      revision: stock.revision,
      revisionSha256: stock.revisionSha256,
      operationId: stock.operations.find((op) => op.kind === "create")!.operationId,
      input: { values: { [field]: "Lanterns" } },
      idempotencyKey: "seed-stock",
    });
    await writeWorkspaceFiles(workspace, [
      {
        path: "Tally/app.publish.json",
        contents: JSON.stringify({
          version: 1,
          entryPath: "main.ts",
          inputs: ["main.ts"],
          packageMap: {},
          dataset: { kind: "dataset", datasetPath, operationIds: [read.operationId] },
        }),
      },
      {
        path: "Tally/main.ts",
        contents: `
        const form = document.createElement("form");
        const button = document.createElement("button");
        document.body.style.cssText = "font: 16px system-ui; padding: 24px; color: #192e42";
        button.style.cssText = "border: 0; border-radius: 8px; padding: 12px 18px; background: #195c54; color: white; font: inherit";
        let count = 0;
        const paint = () => button.textContent = "Fair tally · " + count;
        form.onsubmit = (event) => { event.preventDefault(); count++; paint() };
        paint();
        form.append(button);
        document.body.append(form);
        window.addEventListener("message", (event) => {
          if (event.source !== window.parent || event.data?.kind !== "dohc-app-channel") return;
          const port = event.ports[0];
          port.onmessage = ({ data }) => {
            const text = document.createElement("p");
            text.textContent = data.ok ? "From Stock · " + data.value.result.rows.map(row => row.values[${JSON.stringify(field)}]).join(", ") : "Read failed";
            document.body.append(text);
          };
          port.postMessage({ id: crypto.randomUUID(), op: "backend.invoke", readOnly: true, operation: ${JSON.stringify(read.name)}, idempotencyKey: crypto.randomUUID(), input: { limit: 50 } });
        });
      `,
      },
    ]);
    await waitForWorkspaceFile(page, workspaceId, "Tally/app.publish.json");
    await waitForWorkspaceFile(page, workspaceId, "Tally/main.ts");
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
    await sheet.getByRole("button", { name: "Include Stock" }).click();
    const preview = sheet.getByRole("region", { name: "What this invitation includes" });
    await expect(preview.getByRole("listitem").filter({ hasText: "Tally" })).toContainText(
      "Include separately in Manage apps",
    );
    await sheet.getByTestId("share-email").fill(`${person}@dohc.test`);
    await sheet.getByTestId("share-create").click();
    const level = sheet.locator('[data-testid^="share-person-access-"]').first();
    await expect(level).toContainText("Can view", { timeout: 30_000 });
    const grantId = (await level.getAttribute("data-testid"))!.slice("share-person-access-".length);
    const shareCode = await page.evaluate(async (grantId) => {
      const api = (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop;
      const row = (await api.listRelayShares()).granted.find((grant) => grant.grantId === grantId)!;
      const result = await api.getShareCopyDetails({ shareId: row.shareId, grantId });
      if (result.status !== "active") throw Error("Missing share code");
      return result.shareCode;
    }, grantId);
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
    await expect(button("Remove")).toBeEnabled({ timeout: 30_000 });
    const first = await inventory();
    expect(first).toHaveLength(1);
    await seedCloudCredentials(received, {
      serverUrl: baseUrl,
      relayUrl: baseUrl,
      userId: person,
      email: `${person}@dohc.test`,
      token: `test:${person}`,
    });
    recipient = await launchDesktopApp({
      workspace: received,
      env: {
        DOHC_TEST_APP_NETWORK: JSON.stringify({
          hosts: { "public.test": ["93.184.215.14"] },
          routes: { "93.184.215.14:80": relay.port },
        }),
      },
    });
    const { page: desk, app } = recipient;
    await desk.getByTestId("first-run-open-share").click();
    await desk.getByTestId("open-share-code").fill(shareCode);
    await desk.getByTestId("open-share-start").click();
    await expect(desk.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    const card = desk.getByRole("article", { name: "Shared app" });
    const open = card.getByRole("button", { name: "Open app", exact: true });
    await expect(open).toBeVisible({ timeout: 60_000 });
    await expect(desk.locator("webview")).toHaveCount(0);
    await expect(desk.getByText("Tally", { exact: true })).toHaveCount(0);
    await desk.screenshot({ path: info.outputPath("received.png") });
    const inApp = (script: string) =>
      app.evaluate(
        ({ webContents }, code) =>
          webContents
            .getAllWebContents()
            .find((entry) => entry.getType() === "webview")
            ?.mainFrame.framesInSubtree.find((frame) => frame.url === "about:srcdoc")
            ?.executeJavaScript(code, true),
        script,
      );
    const openTally = async () => {
      await open.click();
      await expect
        .poll(() => inApp("document.body?.innerText"), { timeout: 30_000 })
        .toContain("Fair tally · 0");
      await expect
        .poll(() => inApp("document.body?.innerText"), { timeout: 30_000 })
        .toContain("From Stock · Lanterns");
    };
    await openTally();
    await inApp("document.querySelector('button').click()");
    expect(await inApp("document.body.innerText")).toContain("Fair tally · 1");
    expect(await inApp("typeof window.dohcDesktop")).toBe("undefined");
    expect(
      await inApp("fetch('http://public.test/',{mode:'no-cors'}).then(()=>true,()=>false)"),
    ).toBe(false);
    await desk.screenshot({ path: info.outputPath("running.png") });
    await card.getByRole("button", { name: "Close app" }).click();
    await openTally();
    await button("Done").click();
    await manage();
    await button("Review").click();
    await button("Update app").click();
    await expect(button("Remove")).toBeEnabled({ timeout: 30_000 });
    const next = await inventory();
    expect(next).toHaveLength(1);
    expect(next[0]!.reference).toBe(first[0]!.reference);
    expect(next[0]!.publicationId).not.toBe(first[0]!.publicationId);
    await expect(desk.locator("webview")).toHaveCount(0, { timeout: 45_000 });
    await openTally();
    await sheet.screenshot({ path: info.outputPath("included.png") });
    await button("Remove").click();
    await expect(button("Review")).toBeEnabled();
    expect(await inventory()).toEqual([]);
    await expect(level).toContainText("Can view");
    await expect(desk.locator("webview")).toHaveCount(0, { timeout: 45_000 });
    await expect(desk.getByRole("article", { name: "Not shared" })).toContainText(
      "isn't part of this share",
    );
    // Re-inclusion creates a new approval. Ben can open it with the owner offline.
    await button("Review").click();
    await button("Include app").click();
    await expect(button("Remove")).toBeEnabled({ timeout: 30_000 });
    expect((await inventory())[0]!.publicationId).not.toBe(next[0]!.publicationId);
    await desktop.close();
    desktop = null;
    await desk.getByRole("button", { name: "Refresh", exact: true }).click();
    await openTally();
  } finally {
    await cleanupDesktopWorkspace(recipient, received);
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
