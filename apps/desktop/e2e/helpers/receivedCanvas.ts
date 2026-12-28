import { expect, type Page } from "@playwright/test";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mintLocalhostCa } from "../../../../services/share-web/src/testing/localhostCa";
import type { McpConfigResult } from "../../src/ipc/bridgeContract";
import { resolveEngineBinary } from "../../src/testing/engineBinary";
import { startServerProxy } from "./selfHostOnboarding";
import { launchDesktopApp, type LaunchedDesktopApp } from "./desktopApp";
import { datasetDefinitionFromDrafts } from "../../src/renderer/collections/datasetDefinitionFromDrafts";
import { installPrivateAgent } from "./agentTools";
import { runDohcCli, waitForCliEndpoint } from "./dohcCli";
import { spawnSyncRelay, type SyncRelayHandle } from "./syncRelay";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openShareFromFirstRun,
  openWorkspaceFromFirstRun,
  placeCanvasTable,
  seedCloudCredentials,
  seedSyncedOwner,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./workspace";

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
const OWNER_WS = "shared-canvas-owner";

type List = Pick<Described["dataset"], "datasetId" | "revision" | "revisionSha256"> & {
  datasetPath: string;
  field: string;
  fields: Record<string, string>;
  op(kind: string): { operationId: string };
};

export function canvasGrant(desk: Page, folder: string, user: string) {
  return desk.evaluate(
    async ({ path, user }) => {
      const api = window.dohcDesktop!;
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
}

export function canvasLists(page: () => Page, workspaceId: string, folder: string) {
  const dataset = <T>(input: Record<string, unknown>) =>
    page().evaluate(
      async (request) => window.dohcDesktop!.dataset(request as never) as Promise<T>,
      { workspaceId, ...input },
    );

  async function seedLists(handoff = false) {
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
      const fields = Object.fromEntries(
        described.tables[0]!.fields.map((entry) => [entry.name, entry.fieldId]),
      );
      const values =
        handoff && name === "Stock"
          ? {
              [fields.Name!]: "Medium shirts",
              [fields.Available!]: 18,
              [fields["Draft order"]!]: 20,
            }
          : { [fields.Name!]: value };
      await dataset({
        action: "invoke",
        ...pinned,
        operationId: op("create").operationId,
        input: { values },
        idempotencyKey: `seed-${name}`,
      });
      return { ...pinned, datasetId: described.datasetId, op, field: fields.Name!, fields };
    };
    const stock = await seeded("Stock", "Lanterns");
    const prices = await seeded("Prices", "Secret price");

    return { stock, prices };
  }
  return { dataset, seedLists };
}

export async function withReceivedCanvas(
  check: (share: {
    owner: LaunchedDesktopApp;
    recipient: LaunchedDesktopApp;
    whileOwnerOffline(work: () => Promise<void>): Promise<LaunchedDesktopApp>;
    // Closes the recipient's dohc, which ends any agent it runs, then lists every private question an
    // agent of theirs was started for.
    closeRecipientAndListAsks(): Promise<string[]>;
    ownerRoot: string;
    page: LaunchedDesktopApp["page"];
    title: string;
    folder: string;
    pagePath: string;
    reference: string;
    shared: { shareId: string };
    grantId: string;
    workspaceId: string;
    profileAt(
      level: "edit" | "comment" | "view",
    ): Promise<Exclude<McpConfigResult, { unavailable: true }>>;
    invokeAtRelay(input: object): Promise<Response>;
    stock: List;
    prices: List;
    dataset<T>(input: Record<string, unknown>): Promise<T>;
    cli<V extends keyof CliResultByVerb>(...args: string[]): Promise<CliResultByVerb[V]>;
  }) => Promise<void>,
  options: {
    live?: boolean;
    handoff?: boolean;
    room?: { post: string; reply: string };
  } = {},
) {
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let proxy: Awaited<ReturnType<typeof startServerProxy>> | undefined;
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    const env: Record<string, string> = {};
    if (options.live) {
      const ca = await mintLocalhostCa(ownerTemp.baseDir);
      proxy = await startServerProxy(ca);
      Object.assign(env, {
        NODE_EXTRA_CA_CERTS: ca.caPath,
        DOHC_ENGINE_TEST_RELAY_CA_MODE: "1",
        DOHC_ENGINE_TEST_RELAY_CA_FILE: ca.caPath,
        DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY: "0",
      });
    }
    // A relay serves the widgets' references to a share only with a link key, as a deployed one does.
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      ...(proxy
        ? {
            editLinks: {
              engineExecutable: resolveEngineBinary(),
              publicOrigin: proxy.origin,
              trustEnv: env,
            },
          }
        : {}),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: proxy?.origin ?? "http://127.0.0.1:4199",
      },
    });
    proxy?.routeRelayTo(relay.baseUrl);
    const origin = proxy?.origin ?? relay.baseUrl;
    await seedSyncedOwner(ownerTemp, {
      baseUrl: relay.baseUrl,
      workspaceId: OWNER_WS,
      userId: OWNER,
      serverUrl: origin,
      email: `${OWNER}@dohc.test`,
    });

    owner = await launchDesktopApp({ workspace: ownerTemp, env });
    await openWorkspaceFromFirstRun(owner.page, ownerTemp);
    const title = await createCanvas(owner.page);
    if (options.room) {
      const room = owner.page.locator("[data-current-canvas] [data-canvas-room]");
      await room.getByTestId("chats-lane-composer").fill(options.room.post);
      await room.getByRole("button", { name: "Send message", exact: true }).click();
      // Focus holds the message's actions open. A hover loses them when the list moves under it.
      await room.getByTestId("chats-lane-reply-in-thread").focus();
      await room.getByTestId("chats-lane-reply-in-thread").click();
      await room.getByTestId("chats-lane-thread-composer").fill(options.room.reply);
      await room.getByRole("button", { name: "Send reply", exact: true }).click();
      await expect(room.getByTestId("chats-lane-thread-panel")).toContainText(options.room.reply);
      await owner.page.keyboard.press("Escape");
    }
    const id = await owner.page
      .locator("[data-current-canvas]")
      .getAttribute("data-current-canvas");
    const folder = `canvas-${id}`;
    const pagePath = `${folder}/Plan.md`;
    // New widgets cascade, so Stock, placed last, sits above Prices.
    await createCanvasList(owner.page, "Prices");
    const { dataset, seedLists } = canvasLists(() => owner!.page, OWNER_WS, folder);
    if (options.handoff) {
      const definition = datasetDefinitionFromDrafts({
        name: "Stock",
        schemaPath: "Stock/schema.sql",
        operationsPath: "Stock/operations.js",
        fields: [
          { name: "Name", type: "text", required: true, unique: false },
          { name: "Available", type: "number", required: true, unique: false },
          { name: "Draft order", type: "number", required: true, unique: false },
        ],
      });
      // The organizer can correct the order, never the printer's stock count.
      const order = definition.tables[0]!.fields.find((f) => f.name === "Draft order")!;
      definition.operations.find((op) => op.kind === "edit")!.fieldIds = [order.fieldId];
      expect(await dataset({ action: "create", definition })).toMatchObject({ kind: "approved" });
      await placeCanvasTable(owner.page, "Stock");
    } else await createCanvasList(owner.page, "Stock");
    const { stock, prices } = await seedLists(options.handoff);
    const plan = options.handoff
      ? "Avoid backorders. Check the draft against available stock."
      : "Bring the float to the fair.";
    await writeWorkspaceFiles(ownerTemp, [
      { path: pagePath, contents: "# Plan\n\n" + plan + "\n" },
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
    await expect(canvasWidget(owner.page, "Plan")).toContainText(plan);

    const shareFiles = async () => {
      const shared = await owner!.page.evaluate(
        async (input) => window.dohcDesktop!.createRelayShare(input),
        {
          workspaceId: OWNER_WS,
          recipientEmail: `${RECIPIENT}@dohc.test`,
          paths: [folder],
          access: "edit" as const,
        },
      );
      // The owner grants the recipient reading and changing Stock's records.
      // Prices gets no grant.
      const db = new DatabaseSync(relay!.dbPath, { readOnly: true });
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
      return { ...shared, grantId };
    };
    const shared = options.room
      ? await cli<"shareCanvas">(
          "share",
          "canvas",
          folder,
          "--to",
          `${RECIPIENT}@dohc.test`,
          "--level",
          "edit",
          "--list",
          `${stock.datasetId}=${stock.op("read").operationId},${stock.op("edit").operationId}`,
        )
      : await shareFiles();
    const { grantId, shareCode } = shared;
    if (!shareCode) throw Error("Missing canvas invitation");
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
      serverUrl: origin,
      relayUrl: origin,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    const recipientEnv: NodeJS.ProcessEnv = options.handoff
      ? { ...env, ...(await installPrivateAgent(recipientTemp)) }
      : env;
    recipient = await launchDesktopApp({ workspace: recipientTemp, env: recipientEnv });
    const page = recipient.page;
    await openShareFromFirstRun(page, shareCode);
    await expect(page.locator(".cv-shell")).toHaveCount(0);

    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible({
      timeout: 60_000,
    });
    const workspaceId = await page.evaluate(async () => {
      const registry = await window.dohcDesktop!.getWorkspaceRegistry();
      return registry.workspaces.find((entry) => entry.shareView)!.workspaceId;
    });
    const profile = async () => {
      const config = await recipient!.page.evaluate(
        (workspaceId) => window.dohcDesktop!.getMcpConfig({ workspaceId }),
        workspaceId,
      );
      if ("unavailable" in config) throw new Error(config.message);
      return config;
    };
    await check({
      ownerRoot: ownerTemp.rootPath,
      workspaceId,
      profileAt: async (level) => {
        if ((await profile()).args.at(-1) !== level) {
          await cli("share", "level", shared.shareId, grantId, level);
          const refresh = page.getByRole("button", { name: "Refresh", exact: true });
          await refresh.click();
          // The profile can show the new level while Refresh still replaces the file session.
          await expect(refresh).toBeEnabled({ timeout: 30_000 });
        }
        await expect
          .poll(async () => (await profile()).args.at(-1), { timeout: 30_000 })
          .toBe(level);
        return profile();
      },
      owner,
      recipient,
      async whileOwnerOffline(work) {
        await owner!.close();
        owner = null;
        await work();
        owner = await launchDesktopApp({ workspace: ownerTemp, env });
        await openWorkspaceFromFirstRun(owner.page, ownerTemp);
        await waitForCliEndpoint(ownerTemp.homeDir);
        return owner;
      },
      async closeRecipientAndListAsks() {
        await recipient!.close();
        recipient = null;
        const asks = await readFile(recipientEnv.FAKE_RUNNER_ASKS!, "utf8");
        return asks
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string);
      },
      page,
      title,
      folder,
      pagePath,
      reference,
      shared,
      grantId,
      invokeAtRelay: (input) =>
        fetch(
          `${relay!.baseUrl}/sync/shares/${encodeURIComponent(shared.shareId)}/datasets/${stock.datasetId}/invoke`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer test:${RECIPIENT}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          },
        ),
      stock,
      prices,
      dataset,
      cli,
    });
  } finally {
    await proxy?.close();
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
}
