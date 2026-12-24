import { readFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import type { OwnerAppPublicationRequest } from "../../packages/cli/src/appPublication";
import type { DatasetRequest } from "../../packages/cli/src/dataset";
import { launchDesktopApp } from "../../apps/desktop/e2e/helpers/desktopApp";
import {
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "../../apps/desktop/e2e/helpers/sharedDatasetBrowser";
import { spawnSyncRelay } from "../../apps/desktop/e2e/helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
} from "../../apps/desktop/e2e/helpers/workspace";
import { importObservations } from "./ingest";

const appRoot = "quant-workbench";
const descriptorPath = appRoot + "/data/dataset.json";
const reportRoot = appRoot + "/report";
const publish = (page: Page, request: OwnerAppPublicationRequest) =>
  page.evaluate((input) => window.dohcDesktop!.publishOwnerApp(input), request);
const dataset = (page: Page, request: DatasetRequest) =>
  page.evaluate((input) => window.dohcDesktop!.dataset(input), request);

function manifestInputs(path: string): string[] {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")).inputs;
}

async function copyApp(root: string) {
  const source = fileURLToPath(new URL(".", import.meta.url));
  await cp(source, join(root, appRoot), {
    recursive: true,
    filter: (path) => !/(?:\.test|\.spec|\.config)\.ts$|README\.md$/.test(path),
  });
}

async function activate(page: Page, workspaceId: string) {
  for (const path of [
    "app.publish.json",
    ...manifestInputs("app.publish.json"),
    "report/app.publish.json",
    ...manifestInputs("report/app.publish.json").map((input) => "report/" + input),
    "data/dataset.json",
    "data/schema.sql",
    "data/operations.js",
  ]) {
    await waitForWorkspaceFile(page, workspaceId, appRoot + "/" + path);
  }
  const prepared = await dataset(page, { action: "prepare", workspaceId, descriptorPath });
  if (prepared.kind !== "prepared") throw new Error("Expected a prepared Collection.");
  const approved = await dataset(page, {
    action: "approve",
    workspaceId,
    preparationId: prepared.preparationId,
    revisionSha256: prepared.revision.revisionSha256,
  });
  if (approved.kind !== "approved") throw new Error("Expected an approved Collection.");
  return approved.revision;
}

test("a view link opens the selected SignalBook report through the relay", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  const workspaceId = randomUUID();
  const userId = "signalbook-owner";
  const exchangeKey = randomBytes(32).toString("base64url");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let relay: Awaited<ReturnType<typeof spawnSyncRelay>> | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  try {
    await copyApp(workspace.rootPath);
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    const claimed = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer test:${userId}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claimed.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: userId },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId,
      token: `test:${userId}`,
    });
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150" } });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const revision = await activate(page, workspaceId);
    async function invoke(
      operation: string,
      input: Extract<DatasetRequest, { action: "invoke" }>["input"],
    ) {
      const result = await dataset(page, {
        action: "invoke",
        workspaceId,
        datasetPath: descriptorPath,
        revision: revision.revision,
        revisionSha256: revision.revisionSha256,
        idempotencyKey: randomUUID(),
        input,
        operationId: revision.definition.operations.find((item) => item.name === operation)!
          .operationId,
      });
      if (result.kind !== "invoked") throw new Error(`Expected ${operation} to run.`);
      return result.result;
    }
    const csv = [
      "series,observed_at,value,name,unit,tags_json",
      'temperature,2025-01-01,4,Temperature,C,"{""secret"":""private raw tag""}"',
      'temperature,2025-02-01,18,Temperature,C,"{""secret"":""private raw tag""}"',
    ].join("\n");
    await importObservations(
      "fixture.csv",
      new TextEncoder().encode(csv).buffer,
      async (batch) =>
        (await invoke("importChunk", batch)) as {
          received: number;
          complete: boolean;
          inserted: number;
        },
    );
    const range = { start: "2025-01-01", end: "2025-02-01", ids: ["temperature"], grain: "day" };
    const { id } = (await invoke("saveNote", {
      ...range,
      title: "Local temperature",
      body: "February was warmer.",
    })) as { id: string };
    await invoke("saveNote", { ...range, title: "Private note", body: "Private context" });

    const link = await publish(page, {
      action: "createLink",
      workspaceId,
      appRoot: reportRoot,
      access: "view",
      operationId: randomUUID(),
    });
    if (link.kind !== "linkCreated") throw new Error("Expected a report link.");
    await invoke("setReportLink", { id, grant: link.grantId, version: 0 });
    const prepared = await publish(page, {
      action: "prepare",
      workspaceId,
      appRoot: reportRoot,
      shareId: link.shareId,
      grantId: link.grantId,
    });
    if (prepared.kind !== "prepared") throw new Error("Expected the shared app review.");
    const approved = await publish(page, {
      action: "approve",
      workspaceId,
      approvalId: prepared.approvalId,
      candidateDigest: prepared.candidateDigest,
    });
    if (approved.kind !== "published" || !approved.appQuery)
      throw new Error("Expected a published report.");
    const url = new URL(link.url);
    url.search = approved.appQuery;
    const guest = await shared.browser.newPage({ viewport: { width: 1280, height: 800 } });
    await guest.goto(url.href);
    await guest.getByRole("button", { name: "Open app", exact: true }).click();
    const frame = guest.frameLocator("iframe");
    await expect(frame.getByRole("heading", { name: "Local temperature" })).toBeVisible();
    await expect(frame.getByText("February was warmer.")).toBeVisible();
    await expect(frame.getByText(/Private context|private raw tag/)).toHaveCount(0);
    await expect(frame.getByRole("button", { name: /Import|Save snapshot/ })).toHaveCount(0);
    await expect(frame.getByRole("group", { name: /^Temperature rollups/ })).toBeVisible();
    await frame.getByRole("button", { name: "MA 7" }).click();
    await expect(frame.getByRole("button", { name: "MA 7" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(frame.getByRole("table")).toContainText("Temperature");
    await guest.screenshot({ path: info.outputPath("signalbook-report.png"), fullPage: true });
    await invoke("setReportLink", { id, grant: null, version: 1 });
    await guest.goto(url.href);
    await guest.getByRole("button", { name: "Open app", exact: true }).click();
    await expect(frame.getByText("No report is linked", { exact: true })).toBeVisible();
    expect(shared.failures).toEqual([]);
  } finally {
    await shared?.close();
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
