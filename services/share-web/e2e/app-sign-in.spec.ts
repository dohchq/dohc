import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createAppAuth } from "@dohc/workspace-auth/appAuth";
import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { datasetBaseFolder, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { compileClosedApp } from "../../../apps/desktop/src/workspaces/closedAppCompiler";
import { sourceCaptureAdapter } from "../../../apps/desktop/src/testing/sourceCaptureAdapter";
import {
  APP_PUBLICATION_LIMITS,
  prepareOwnerAppPublication,
} from "../../../apps/desktop/src/workspaces/ownerAppPublication";
import { compileDatasetOperations } from "../../sync-relay/src/datasetCompiler";
import { hashLinkBearer } from "../../sync-relay/src/linkSecurity";
import { createSyncRelayHandler } from "../../sync-relay/src/server";
import { openSyncRelayStorage } from "../../sync-relay/src/storage";
import { createShareWebApplication } from "../src/server";
import { testCertificate } from "./testCertificate";

// App sign-ins live in Postgres. Set POSTGRES_URL to a database this run may add a schema to.
const postgresUrl = process.env.POSTGRES_URL;
const viewerOrigin = "https://viewer.example.com";
const id = (n: number) => `c0010000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NAME = id(4);
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Orders",
  schemaPath: "orders/schema.sql",
  operationsPath: "orders/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Orders",
      sqlName: "orders",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: NAME,
          name: "Item",
          sqlColumn: "item",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: id(5),
          name: "Placed by",
          sqlColumn: "placed_by",
          type: "text",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(6),
      name: "place",
      label: "Place",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [NAME],
      rowStamp: { fieldId: id(5), value: "caller.id" },
    },
    {
      operationId: id(7),
      name: "mine",
      label: "Mine",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(3), NAME],
      rowFilter: { fieldId: id(5), equals: "caller.id" },
    },
  ],
};
const schemaSql =
  "CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,placed_by TEXT,_record_version INTEGER NOT NULL DEFAULT 1);";
const operationSource = generateDatasetOperations(definition);
// An ordinary app on dohc/app: it asks who signed in, and orders only after a sign-in.
const appSource = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppBackendError, AppProvider, useApp, useAppUser } from "dohc/app";
function Orders() {
  const app = useApp();
  const { user, canSignIn, signIn, signOut } = useAppUser();
  const [note, setNote] = useState("");
  const [items, setItems] = useState("");
  const order = async (item: string) => {
    try {
      await app.invoke("place", { values: { "${NAME}": item } });
      const mine = await app.read<{ rows: { values: Record<string, string> }[] }>("mine", {});
      setItems(mine.rows.map((row) => row.values["${NAME}"]).sort().join(","));
      setNote("Ordered");
    } catch (error) {
      setNote(error instanceof AppBackendError ? (error.refusal?.code ?? "refused") : "failed");
    }
  };
  if (user === undefined) return <p id="who">Loading</p>;
  return (
    <main>
      <p id="who">{user ? "Signed in as " + user.email : canSignIn ? "Signed out" : "No sign-in"}</p>
      <input id="item" defaultValue="Tea" />
      <button id="order" onClick={() => void order((document.getElementById("item") as HTMLInputElement).value)}>Order</button>
      {user ? <button onClick={() => void signOut()}>Sign out</button> : <button onClick={() => void signIn()}>Sign in</button>}
      <p id="note">{note}</p>
      <p id="items">{items}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<AppProvider><Orders /></AppProvider>);
`;

async function fixture(pool: Pool) {
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  const datasetFile = Buffer.from(JSON.stringify(definition));
  const manifest = {
    version: APP_PUBLISH_VERSION,
    signIn: true,
    entryPath: "app.tsx",
    inputs: ["app.tsx"],
    packageMap: {},
    dataset: {
      kind: "dataset",
      datasetPath: "orders/dataset.json",
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationIds: definition.operations.map((operation) => operation.operationId),
    },
  };
  const prepared = await prepareOwnerAppPublication(
    { workspaceId: "w", appRoot: "orders", shareId: "s", grantId: "g" },
    {
      shareId: "s",
      grantId: "g",
      generation: 1,
      status: "active",
      revokedAtMs: null,
      selector: { paths: ["orders"], versionId: null },
    },
    {
      signal: new AbortController().signal,
      assertCurrent() {},
      compile: compileClosedApp,
      async resolveDatasetRevision() {
        return revision;
      },
      adapter: sourceCaptureAdapter(
        new Map<string, Uint8Array>([
          ["orders/app.publish.json", Buffer.from(JSON.stringify(manifest))],
          ["orders/app.tsx", Buffer.from(appSource)],
          ["orders/dataset.json", datasetFile],
        ]),
      ),
      deferredWrites: [],
    },
  );
  const directory = mkdtempSync(join(tmpdir(), "dohc-app-sign-in-")),
    storage = openSyncRelayStorage(join(directory, "relay.sqlite"));
  const datasetHost = await storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: join(directory, "workers"),
    blobDirectory: join(directory, "blobs"),
    limits: APP_PUBLICATION_LIMITS,
    compileOperations: compileDatasetOperations,
    nowMs: () => Date.now(),
    onShutdownError(error) {
      throw error;
    },
  });
  const linkKey = "app-sign-in-browser-link-key-with-thirty-two-bytes",
    exchangeKey = "app-sign-in-browser-relay-exchange-key-thirty-two",
    secret = "S".repeat(43);
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  // The relay serves a Collection's apps only while the owner's synced files hold its dataset.json.
  const datasetSha = createHash("sha256").update(datasetFile).digest("hex"),
    datasetPath = `${datasetBaseFolder(definition)}/dataset.json`;
  storage.putBlob({ workspaceId: "w", sha256: datasetSha, content: datasetFile, createdAtMs: 1 });
  storage.appendLogBatch({
    workspaceId: "w",
    originId: "owner-desktop",
    ops: [
      {
        originSeq: 0,
        opKind: "moment.append",
        recordedAtMs: 1,
        payloadJson: JSON.stringify({
          momentId: "dataset-file",
          versionId: "main",
          objectId: "dataset-file",
          path: datasetPath,
          recordedAtMs: 1,
          operation: "write",
          beforePresent: "null",
          payloadBeforeBlobSha256: null,
          payloadBeforePath: null,
          payloadAfterBlobSha256: datasetSha,
          payloadAfterPath: datasetPath,
          payloadAfterContentKind: "text",
          payloadAfterByteLength: datasetFile.byteLength,
          metadata: { origin: "api" },
        }),
      },
    ],
  });
  storage.createFileLinkShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["orders"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "g",
      shareId: "s",
      principalKind: "link",
      principalUserId: null,
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
    credential: {
      credentialId: "credential",
      grantId: "g",
      secretSealed: null,
      secretHash: hashLinkBearer(secret, linkKey),
      generation: 1,
      mintedAtMs: 1,
      retiredAtMs: null,
    },
    guard() {},
  });
  const sent: EmailMessage[] = [];
  const relay = createSyncRelayHandler({
    storage,
    datasetHost,
    appPublicationLimits: APP_PUBLICATION_LIMITS,
    linkKey,
    relayExchangeKey: exchangeKey,
    shareWebOrigin: viewerOrigin,
    appAuth: createAppAuth({
      pool,
      secret: "app-sign-in-browser-secret-0123456789abcdef",
      siteOrigin: viewerOrigin,
      sendEmail: async (message) => void sent.push(message),
    }),
    sendShareInvitationEmail: async () => {},
    resolveActor(request, workspaceId) {
      if (request.headers.get("authorization") === "Bearer owner")
        return { workspaceId, userId: "owner" };
      throw Error("Only the owner signs in here.");
    },
  });
  const owner = async (action: string, body: unknown) => {
    const response = await relay(
      new Request(`https://relay.example.org/sync/w/datasets/${definition.datasetId}/${action}`, {
        method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    if (!response.ok) throw Error(`Owner ${action}: ${response.status} ${await response.text()}`);
  };
  await owner("activate", { revision, schemaSql, operationSource, capacityBytes: 1024 * 1024 });
  const { publicationId } = storage.publishAppPublication({
    workspaceId: "w",
    shareId: "s",
    grantId: "g",
    generation: 1,
    ownerUserId: "owner",
    candidate: prepared.candidate,
    limits: APP_PUBLICATION_LIMITS,
    nowMs: Date.now(),
    blobs: prepared.files.map((file) => ({ sha256: file.sha256, bytes: file.bytes })),
  });
  await owner("binding", { publicationId, enabled: true });
  const application = createShareWebApplication({
    relayUrl: "https://relay.example.org",
    publicRelayUrl: "https://relay.example.org",
    relayExchangeKey: exchangeKey,
    publicHosts: new Set(["viewer.example.com"]),
    appLaunch: { viewerOrigin, appDomain: "example.net" },
    viewerAssetsDir: fileURLToPath(new URL("../viewer/dist", import.meta.url)),
    fetchRelay: relay,
  });
  return {
    application,
    relay,
    publicationId,
    secret,
    sent,
    async close() {
      await datasetHost.close();
      storage.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    },
  };
}

test.skip(!postgresUrl, "Set POSTGRES_URL to run app sign-in against Postgres.");

test("a link visitor signs in on the link's page, and row rules keep each visitor's orders", async () => {
  const schema = `app_sign_in_e2e_${Date.now()}`;
  const pool = new Pool({ connectionString: postgresUrl, options: `-c search_path=${schema}` });
  await pool.query(`create schema "${schema}"`);
  const migrations = new URL(
    "../../../packages/workspace-postgres/src/db/migrations/",
    import.meta.url,
  );
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    await pool.query(readFileSync(new URL(file, migrations), "utf8"));
  const f = await fixture(pool);
  const { tls, spki } = testCertificate("dohc-app-sign-in", [
    "viewer.example.com",
    "*.example.net",
  ]);
  const server = https.createServer(tls, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
    // As share-web's listener does, the visitor's network address comes from the socket.
    headers.set("x-dohc-share-web-client-ip", "127.0.0.1");
    const result = await f.application.handle(
      new Request(`https://${request.headers.host}${request.url}`, {
        method: request.method,
        headers,
        ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    response.writeHead(result.status, {
      ...Object.fromEntries(result.headers),
      ...(result.headers.has("set-cookie") ? { "set-cookie": result.headers.getSetCookie() } : {}),
    });
    response.end(Buffer.from(await result.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Listener unavailable");
  let browser: Browser | undefined;
  const shots = process.env.DOHC_APP_SIGN_IN_SHOTS;
  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        `--ignore-certificate-errors-spki-list=${spki}`,
        `--host-resolver-rules=MAP viewer.example.com 127.0.0.1:${address.port},MAP *.example.net 127.0.0.1:${address.port}`,
        "--no-proxy-server",
      ],
    });
    const visit = async (opened?: Page) => {
      const page = opened ?? (await (await browser!.newContext()).newPage());
      await page.goto(`${viewerOrigin}/s/?app=${f.publicationId}#${f.secret}`);
      // The first visit acknowledges this app. A return in the same tab launches it automatically.
      if (!opened) await page.getByRole("button", { name: "Open app" }).click();
      await expect(page).toHaveURL(/^https:\/\/[a-f0-9]{48}\.example\.net\/bootstrap$/);
      return page;
    };
    const app = (page: Page) => page.frameLocator("iframe");
    const signIn = async (page: Page, email: string, shot?: string) => {
      await app(page).getByRole("button", { name: "Sign in" }).click();
      await expect(page).toHaveURL(
        new RegExp(`/s/[A-Za-z0-9_-]{12}\\?app=${f.publicationId}&sign-in$`),
      );
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send code" }).click();
      await expect(page.getByText(`dohc sent a 6-digit code to ${email}.`)).toBeVisible();
      const message = f.sent.at(-1)!;
      expect(message.to).toBe(email);
      expect(message.text).toContain("to sign in to an app. It works for");
      const code = /^\d{6}$/m.exec(message.text)![0];
      await page.getByLabel("Code").fill(code === "000000" ? "000001" : "000000");
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("alert")).toHaveText(
        "That code is wrong or has expired. Ask for a new code.",
      );
      if (shot) await page.screenshot({ path: join(shot, "sign-in-form.png") });
      await page.getByLabel("Code").fill(code);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page).toHaveURL(/^https:\/\/[a-f0-9]{48}\.example\.net\/bootstrap$/);
      await expect(app(page).locator("#who")).toHaveText(`Signed in as ${email}`);
    };
    const order = async (page: Page, item: string) => {
      await app(page).locator("#item").fill(item);
      await app(page).getByRole("button", { name: "Order" }).click();
    };

    const ada = await visit();
    await expect(app(ada).locator("#who")).toHaveText("Signed out");
    await order(ada, "Tea");
    await expect(app(ada).locator("#note")).toHaveText("sign_in_required");
    await signIn(ada, "ada@example.test", shots);
    await order(ada, "Tea");
    await expect(app(ada).locator("#items")).toHaveText("Tea");
    if (shots) await ada.screenshot({ path: join(shots, "signed-in-app.png") });

    // Another visitor of the same link sees only their own orders.
    const bob = await visit();
    await signIn(bob, "bob@example.test");
    await order(bob, "Coffee");
    await expect(app(bob).locator("#items")).toHaveText("Coffee");
    await order(ada, "Cake");
    await expect(app(ada).locator("#items")).toHaveText("Cake,Tea");

    // The visitor's sign-in never reaches the app's page or frame.
    expect(await ada.evaluate(() => document.cookie)).toBe("");
    expect(
      (await ada.context().cookies(viewerOrigin)).find((cookie) =>
        cookie.name.startsWith("__Host-dohc-app-user-"),
      ),
    ).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" });

    await app(ada).getByRole("button", { name: "Sign out" }).click();
    await expect(ada).toHaveURL(/^https:\/\/[a-f0-9]{48}\.example\.net\/bootstrap$/);
    await expect(app(ada).locator("#who")).toHaveText("Signed out");
    await order(ada, "Pie");
    await expect(app(ada).locator("#note")).toHaveText("sign_in_required");
    await order(bob, "Juice");
    await expect(app(bob).locator("#items")).toHaveText("Coffee,Juice");

    // The owner sees who signed in. Removing Bob signs him out, and signing in again starts him with no orders.
    const asOwner = (path: string, method = "GET") =>
      f.relay(
        new Request(`https://relay.example.org/sync/w/app-users/s${path}`, {
          method,
          headers: { authorization: "Bearer owner" },
        }),
      );
    const { users } = (await (await asOwner("")).json()) as {
      users: { appUserId: string; email: string }[];
    };
    expect(users.map((user) => user.email).sort()).toEqual([
      "ada@example.test",
      "bob@example.test",
    ]);
    const bobId = users.find((user) => user.email === "bob@example.test")!.appUserId;
    expect(await (await asOwner(`/${bobId}`, "DELETE")).json()).toEqual({ removed: true });
    await order(bob, "Soup");
    await expect(app(bob).locator("#note")).toHaveText("sign_in_required");
    await visit(bob);
    await expect(app(bob).locator("#who")).toHaveText("Signed out");
    await signIn(bob, "bob@example.test");
    await order(bob, "Soup");
    await expect(app(bob).locator("#items")).toHaveText("Soup");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.close();
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined);
    await pool.end();
  }
});
