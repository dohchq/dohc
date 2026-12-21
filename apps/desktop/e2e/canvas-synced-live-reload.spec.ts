import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mintLocalhostCa } from "../../../services/share-web/src/testing/localhostCa";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { resolveEngineBinary } from "../src/testing/engineBinary";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { startServerProxy } from "./helpers/selfHostOnboarding";
import { sharedDatasetViewerOrigin } from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const OWNER = "canvas-synced-live-reload-owner";
const APP = "orders";
const DATASET_PATH = `${APP}/data/dataset.json`;

const descriptor = {
  formatVersion: 2,
  datasetId: "c0020000-0000-4000-8000-000000000077",
  name: "Orders",
  tables: [
    {
      name: "Orders",
      sqlName: "orders",
      primaryKey: "id",
      fields: [
        { name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        { name: "Item", sqlColumn: "item", type: "text", required: true },
        { name: "Placed by", sqlColumn: "placed_by", type: "text" },
      ],
    },
  ],
  operations: [
    {
      name: "place",
      label: "Place",
      table: "orders",
      kind: "create",
      access: "link",
      readOnly: false,
      fields: ["item"],
      rowStamp: { field: "placed_by", value: "caller.id" },
    },
    {
      name: "mine",
      label: "Mine",
      table: "orders",
      kind: "read",
      access: "link",
      readOnly: true,
      fields: ["id", "item"],
      rowFilter: { field: "placed_by", equals: "caller.id" },
    },
    {
      name: "all",
      label: "All",
      table: "orders",
      kind: "read",
      access: "owner",
      readOnly: true,
      fields: ["id", "item", "placed_by"],
    },
  ],
};
const definition = parseDatasetDefinition(descriptor, { descriptorPath: DATASET_PATH });
const ITEM = definition.tables[0]!.fields.find(
  (field) => "sqlColumn" in field && field.sqlColumn === "item",
)!.fieldId;

const renderAppSource = (heading: string) => `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppBackendError, AppProvider, useApp, useAppUser } from "dohc/app";
const code = (error: unknown) =>
  error instanceof AppBackendError ? (error.refusal?.code ?? String(error.status)) : "failed";
function Orders() {
  const app = useApp();
  const { user, canSignIn } = useAppUser();
  const [items, setItems] = useState("");
  const refresh = async () => {
    try {
      const mine = await app.read<{ rows: { values: Record<string, string> }[] }>("mine", {});
      setItems(mine.rows.map((row) => row.values["${ITEM}"]).sort().join(",") || "none");
    } catch (error) {
      setItems(code(error));
    }
  };
  useEffect(() => {
    if (user !== undefined) void refresh();
  }, [user]);
  const order = async () => {
    const item = (document.getElementById("item") as HTMLInputElement).value;
    await app.invoke("place", { values: { "${ITEM}": item } });
    await refresh();
  };
  if (user === undefined) return <p id="who">Loading</p>;
  return (
    <main>
      <h1>${heading}</h1>
      <p id="who">{user ? "Signed in as " + user.email : canSignIn ? "Signed out" : "No sign-in"}</p>
      <input id="item" defaultValue="Preview Tea" />
      <button id="order" onClick={() => void order()}>Order</button>
      <p id="items">{items}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<AppProvider><Orders /></AppProvider>);
`;

function appFrame(page: Page, electronApp: ElectronApplication) {
  const run = async (script: string) => {
    const view = page.getByTestId("app-view-webview").filter({ visible: true });
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    return electronApp.evaluate(
      async ({ webContents }, input) => {
        const frame = webContents
          .fromId(input.guestId)
          ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
        return frame ? frame.executeJavaScript(input.script, true) : null;
      },
      { guestId, script },
    ) as Promise<string | null>;
  };
  return {
    text: (selector: string) =>
      run(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`).catch(
        () => null,
      ),
    fill: (selector: string, value: string) =>
      run(`document.querySelector(${JSON.stringify(selector)}).value = ${JSON.stringify(value)}`),
    click: (selector: string) => run(`document.querySelector(${JSON.stringify(selector)}).click()`),
  };
}

test("@canvas-synced-live-reload keeps rebuilding a private app while someone edits another canvas and isolates visitor preview", async () => {
  test.setTimeout(420_000);
  const workspace = await createTempWorkspace();
  const other = await createTempWorkspace();
  const workspaceId = randomUUID();
  let desktop: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  let relay: SyncRelayHandle | null = null;
  let proxy: Awaited<ReturnType<typeof startServerProxy>> | undefined;
  try {
    const ca = await mintLocalhostCa(workspace.baseDir);
    const env = {
      NODE_EXTRA_CA_CERTS: ca.caPath,
      DOHC_ENGINE_TEST_RELAY_CA_MODE: "1",
      DOHC_ENGINE_TEST_RELAY_CA_FILE: ca.caPath,
      DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY: "0",
      DOHC_TEST_SYNC_DEBOUNCE_MS: "150",
      DOHC_TEST_SYNC_BACKOFF_MS: "250",
    };
    proxy = await startServerProxy(ca);
    const origin = proxy.origin;
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      editLinks: { engineExecutable: resolveEngineBinary(), publicOrigin: origin, trustEnv: env },
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    proxy.routeRelayTo(relay.baseUrl);
    const token = `test:${OWNER}`;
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
        remote: { serverUrl: origin, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: origin,
      relayUrl: origin,
      userId: OWNER,
      email: `${OWNER}@dohc.test`,
      token,
    });
    await writeWorkspaceFiles(workspace, [
      {
        path: `${APP}/app.publish.json`,
        contents: JSON.stringify({
          version: APP_PUBLISH_VERSION,
          signIn: true,
          entryPath: "app.tsx",
          datasets: {
            orders: { kind: "dataset", datasetPath: DATASET_PATH, operations: ["place", "mine"] },
          },
        }),
      },
      { path: `${APP}/app.tsx`, contents: renderAppSource("Orders v1") },
      { path: DATASET_PATH, contents: JSON.stringify(descriptor, null, 2) },
      {
        path: `${APP}/data/schema.sql`,
        contents:
          "CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,placed_by TEXT,_record_version INTEGER NOT NULL DEFAULT 1);\n",
      },
      { path: `${APP}/data/operations.js`, contents: generateDatasetOperations(definition) },
    ]);

    desktop = await launchDesktopApp({ workspace, env });
    const { page, app: electronApp } = desktop;
    await expect(
      page.getByRole("button", { name: "New canvas", exact: true }).first(),
    ).toBeVisible();
    await waitForCliEndpoint(workspace.homeDir);

    const cli = async <T = Record<string, unknown>>(command: string, verb: string, input: object) =>
      JSON.parse(
        (
          await runDohcCli(workspace, [
            command,
            verb,
            JSON.stringify({ workspaceId, ...input }),
            "--json",
          ])
        ).stdout,
      ) as T;

    await test.step("Approve the synced Collection and sign-in app", async () => {
      for (const path of [`${APP}/app.publish.json`, `${APP}/app.tsx`, DATASET_PATH]) {
        await waitForWorkspaceFile(page, workspaceId, path);
      }
      const preparedDataset = await cli<{
        preparationId: string;
        revision: { revisionSha256: string };
      }>("dataset", "prepare", { descriptorPath: DATASET_PATH });
      expect(
        await cli("dataset", "approve", {
          preparationId: preparedDataset.preparationId,
          revisionSha256: preparedDataset.revision.revisionSha256,
        }),
      ).toMatchObject({ kind: "approved" });
      const prepared = await cli<{ approvalId: string; candidateDigest: string }>(
        "app",
        "prepareLocal",
        { appRoot: APP },
      );
      await cli("app", "approve", {
        approvalId: prepared.approvalId,
        candidateDigest: prepared.candidateDigest,
      });
    });

    await createCanvas(page);
    const folder = `canvas-${await page.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    const plan = `${folder}/Plan.md`;
    await writeWorkspaceFiles(workspace, [{ path: plan, contents: "# Plan\n\nBring tea.\n" }]);
    await waitForWorkspaceFile(page, workspaceId, plan);
    const recipientEmail = "e2e-recipient@dohc.test";
    const share = await page.evaluate(
      (input) =>
        (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.createRelayShare(
          input,
        ),
      { workspaceId, recipientEmail, paths: [folder], access: "edit" as const },
    );
    // The owner pushes on its own cadence. Open the share once its first pull includes the page.
    await expect
      .poll(
        async () => {
          const response = await fetch(
            `${relay!.baseUrl}/sync/shares/${encodeURIComponent(share.shareId)}/log?since=0&limit=500`,
            { headers: { authorization: "Bearer test:e2e-recipient" } },
          );
          if (!response.ok) return false;
          const { ops } = (await response.json()) as {
            ops: Array<{ payload: { path?: string; payloadAfterPath?: string } }>;
          };
          return ops.some(({ payload }) => (payload.payloadAfterPath ?? payload.path) === plan);
        },
        { timeout: 90_000, intervals: [1000] },
      )
      .toBe(true);
    await seedCloudCredentials(other, {
      serverUrl: origin,
      relayUrl: origin,
      email: recipientEmail,
      userId: "e2e-recipient",
      token: "test:e2e-recipient",
    });
    recipient = await launchDesktopApp({ workspace: other, env });
    const editor = recipient.page;
    await editor.getByTestId("first-run-open-share").click();
    await editor.getByTestId("open-share-code").fill(share.shareCode);
    await editor.getByTestId("open-share-start").click();
    await expect(editor.getByTestId("shared-workspace-view")).toHaveAttribute(
      "data-ready",
      "true",
      { timeout: 90_000 },
    );
    await editor.getByRole("tab", { name: "Files", exact: true }).click();
    await editor
      .getByRole("navigation", { name: "Shared files" })
      .getByRole("button", { name: plan, exact: true })
      .click();
    const note = editor.getByTestId("markdown-editor");
    await expect(note).toContainText("Bring tea.", { timeout: 60_000 });

    await test.step("Place the app on a Canvas and verify it opens cleanly without a mode bar", async () => {
      await createCanvas(page);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      const search = page.getByLabel("Search library");
      await search.fill(APP);
      await page.getByRole("button", { name: new RegExp(`^Add .+, app, ${APP}$`) }).click();
      await expect(search).toBeHidden();
      await page.getByRole("button", { name: "Fit to canvas" }).click();
    });

    const widget = page.locator('article[data-cv-kind="app"]').filter({ visible: true });
    const frame = appFrame(page, electronApp);
    await expect.poll(() => frame.text("h1"), { timeout: 30_000 }).toBe("Orders v1");
    await expect.poll(() => frame.text("#who"), { timeout: 30_000 }).toBe("No sign-in");
    await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("none");
    await expect(page.getByTestId("canvas-app-mode-bar")).toHaveCount(0);

    await test.step("A page edit from the other canvas arrives before the owner's next build", async () => {
      await widget.getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitemradio", { name: "Live reload", exact: true }).click();
      const bar = page.getByTestId("canvas-app-mode-bar");
      await expect(bar).toContainText("Live reload on");

      await note.getByText("Bring tea.").click();
      await editor.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
      await editor.keyboard.type(" Bring coffee too.");
      await expect
        .poll(() => readFile(join(workspace.rootPath, plan), "utf8").catch(() => ""), {
          timeout: 120_000,
          intervals: [1000],
        })
        .toContain("Bring coffee too.");

      await writeFile(join(workspace.rootPath, APP, "app.tsx"), renderAppSource("Orders v2"));
      await expect.poll(() => frame.text("h1"), { timeout: 30_000 }).toBe("Orders v2");
    });

    await test.step("Adding the edited page as an input latches review even after a local revert", async () => {
      const manifest = join(workspace.rootPath, APP, "app.publish.json");
      const original = await readFile(manifest, "utf8");
      await writeFile(
        manifest,
        JSON.stringify({ ...JSON.parse(original), inputs: ["app.tsx", `../${plan}`] }),
      );
      const issue = widget.getByTestId("app-view-live-issue");
      await expect(issue).toContainText("An update needs your permission", { timeout: 30_000 });
      // A roster-only refusal would clear on the next save without the shared input.
      const next = await page.evaluateHandle(() => {
        const events: string[] = [];
        const stop = (
          window as unknown as { dohcDesktop: DohcDesktopBridge }
        ).dohcDesktop.onAppViewEvent((event) => events.push(event.kind));
        return { events, stop };
      });
      try {
        await writeFile(manifest, original);
        await expect
          .poll(() => next.evaluate(({ events }) => events), { timeout: 30_000 })
          .toContain("live-needs-review");
        await expect(issue).toBeVisible();
        expect(await frame.text("h1")).toBe("Orders v2");
      } finally {
        await next.evaluate(({ stop }) => stop());
        await next.dispose();
      }
      await widget.getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitemradio", { name: "Live reload", exact: true }).click();
      await expect(issue).toHaveCount(0);
      await expect.poll(() => frame.text("h1"), { timeout: 30_000 }).toBe("Orders v1");
    });

    await test.step("Visitor preview runs isolated in memory and leaves zero rows on the synced server", async () => {
      await widget.getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitemradio", { name: "Visitor A", exact: true }).click();
      const bar = page.getByTestId("canvas-app-mode-bar");
      await expect(bar).toContainText("Viewing as Visitor A");
      await expect
        .poll(() => frame.text("#who"), { timeout: 30_000 })
        .toBe("Signed in as visitor-a@example.com");
      await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("none");

      await frame.fill("#item", "Preview Tea");
      await frame.click("#order");
      await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("Preview Tea");

      await widget.getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitemradio", { name: "Visitor B", exact: true }).click();
      await expect(bar).toContainText("Viewing as Visitor B");
      await expect
        .poll(() => frame.text("#who"), { timeout: 30_000 })
        .toBe("Signed in as visitor-b@example.com");
      await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("none");

      // Switching back to Visitor A preserves the in-session preview mutation before exiting.
      await widget.getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitemradio", { name: "Visitor A", exact: true }).click();
      await expect(bar).toContainText("Viewing as Visitor A");
      await expect
        .poll(() => frame.text("#who"), { timeout: 30_000 })
        .toBe("Signed in as visitor-a@example.com");
      await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("Preview Tea");

      await bar.getByRole("button", { name: "Exit preview", exact: true }).click();
      await expect(bar).toHaveCount(0);
      await expect.poll(() => frame.text("#who"), { timeout: 30_000 }).toBe("No sign-in");
      await expect.poll(() => frame.text("#items"), { timeout: 30_000 }).toBe("none");

      // Query the sync relay directly (bypassing any local replica cache) to verify zero rows reached the server.
      const { dataset } = await cli<{
        dataset: {
          revision: number;
          revisionSha256: string;
          operations: Array<{ operationId: string; name: string }>;
        };
      }>("dataset", "describe", { datasetPath: DATASET_PATH });
      const allOp = dataset.operations.find((entry) => entry.name === "all")!;
      const relayResponse = await fetch(
        `${relay!.baseUrl}/sync/${encodeURIComponent(workspaceId)}/datasets/${definition.datasetId}/invoke`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            revision: dataset.revision,
            revisionSha256: dataset.revisionSha256,
            operationId: allOp.operationId,
            input: {},
            idempotencyKey: `verify-empty-${randomBytes(6).toString("hex")}`,
          }),
        },
      );
      expect(relayResponse.ok).toBe(true);
      const authoritative = (await relayResponse.json()) as {
        revision: number;
        result: { rows: unknown[] };
      };
      expect(authoritative.revision).toBe(0);
      expect(authoritative.result.rows).toEqual([]);
    });

    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    try {
      await cleanupDesktopWorkspace(recipient, other);
      await relay?.stop();
    } finally {
      await proxy?.close();
      await cleanupDesktopWorkspace(desktop, workspace);
    }
  }
});
