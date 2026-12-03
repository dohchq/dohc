import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { createRecord, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp } from "./helpers/desktopApp";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

// A Collection on a server shows its owner the server's trace, with the calls
// this computer never saw.
test("@server-trace the owner of a Collection on a server sees the server's trace", async () => {
  test.setTimeout(300_000);
  const workspace = await createTempWorkspace(),
    workspaceId = randomUUID(),
    owner = "trace-owner",
    token = `test:${owner}`;
  const copies = join(workspace.rootPath, ".dohc", "local", "dataset-copies");
  let relay: SyncRelayHandle | null = null;
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    relay = await spawnSyncRelay({ dbPath: join(workspace.baseDir, "relay", "relay.sqlite") });
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: owner },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: owner,
      token,
    });
    desktop = await launchDesktopApp({
      workspace,
      env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.keyboard.press("ControlOrMeta+k");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "New Collection", exact: true })
      .click();
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Registrations");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const collection = page.getByRole("region", { name: "Registrations", exact: true });
    await createRecord(collection, "First guest");
    await expect(await fieldCells(collection, "Name")).toHaveText("First guest");
    await expect
      .poll(async () => (await readdir(copies).catch(() => [])).length)
      .toBeGreaterThan(0);

    const listed = await page.evaluate(
      (id) => window.dohcDesktop!.dataset({ workspaceId: id, action: "list" }),
      workspaceId,
    );
    if (listed.kind !== "list" || !listed.datasets[0]) throw Error("Expected the Collection.");
    const dataset = listed.datasets[0];
    const add = dataset.operations.find((operation) => operation.kind === "create")!;
    const name = dataset.tables[0]!.fields.find((field) => field.name === "Name")!;

    // A change this computer never makes, straight to the server.
    const direct = await fetch(
      `${relay.baseUrl}/sync/${workspaceId}/datasets/${dataset.datasetId}/invoke`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          revision: dataset.revision,
          revisionSha256: dataset.revisionSha256,
          operationId: add.operationId,
          input: { values: { [name.fieldId]: "Server guest" } },
          idempotencyKey: `server-only-${randomUUID()}`,
        }),
      },
    );
    expect(direct.status).toBe(200);

    // Both creates, the one this computer made and the one it never saw.
    const onServer = (entries: { operation: string; status: string }[]) =>
      entries.filter((entry) => entry.operation === add.name && entry.status === "ok").length === 2;
    const fromWindow = await page.evaluate(
      ({ id, datasetPath }) =>
        window.dohcDesktop!.dataset({ workspaceId: id, action: "trace", datasetPath, limit: 50 }),
      { id: workspaceId, datasetPath: dataset.datasetPath! },
    );
    if (fromWindow.kind !== "trace") throw Error("Expected a trace.");
    expect(onServer(fromWindow.entries)).toBe(true);
    expect(JSON.stringify(fromWindow)).not.toMatch(/First guest|Server guest/);

    await waitForCliEndpoint(workspace.homeDir);
    const fromCli = (await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "dataset",
        args: {
          cwd: workspace.rootPath,
          actor: "agent",
          request: {
            workspaceId,
            action: "trace",
            datasetPath: dataset.datasetPath!,
            limit: 50,
          } as never,
        },
      },
      { stateDir: workspace.homeDir },
    )) as { kind: string; entries: { operation: string; status: string }[] };
    expect(fromCli.kind).toBe("trace");
    expect(onServer(fromCli.entries)).toBe(true);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
