import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { appendFile, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DESKTOP_CLOSE_GRACE_MS } from "../../../scripts/verification/desktop-close-policy.mjs";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { relayJson } from "./helpers/relayPeer";
import { startServerProxy } from "./helpers/selfHostOnboarding";
import { assertPrivateRoom } from "../src/workspaces/room";
import { testRoomHome } from "../src/workspaces/testRoomHome";
import type { RegistryEntry } from "../src/workspaces/registryStore";
import {
  copyAppLink,
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  createCanvas,
  activeWorkspace,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  seedCloudCredentials,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const OWNER = "canvas-publish-owner";
const LIST = "Requests";
const APP = "requests-form";
const PRIVATE_FILE = "private/plans.md";

test("@canvas-publish an owner publishes a form from the canvas, an outsider submits, and ending the link stops it", async ({}, info) => {
  test.setTimeout(420_000);
  const workspace = await createTempWorkspace();
  const exchangeKey = randomBytes(32).toString("base64url");
  const tag = randomBytes(6).toString("hex");
  // Anything here reaching the relay or a visitor is a leak.
  const canaries = {
    row: `Private row ${tag}`,
    file: `Private file ${tag}`,
    room: `Private conversation ${tag}`,
    table: `Requests ${tag}`,
  };
  const privateIds: string[] = [];
  const token = `test:${OWNER}`;
  const launch = () =>
    launchDesktopApp({
      workspace,
      env: { DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
  let desktop: LaunchedDesktopApp | null = null;
  let relay: SyncRelayHandle | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  const writes: string[] = [];
  let loseAck = true,
    missedAck = false,
    interruptSetup = true,
    loseUpdateReply = false;
  const proxy = await startServerProxy(undefined, {
    dropReply(path, status) {
      if (!loseUpdateReply || status !== 200 || !path.endsWith("/backend/activate")) return false;
      loseUpdateReply = false;
      return true;
    },
    write(path, body) {
      writes.push(path + "\n" + body);
      if (interruptSetup && path.endsWith("/backend/activate")) {
        interruptSetup = false;
        return "drop";
      }
      if (loseAck && path.endsWith("/invoke") && body.includes('"expectedVersion"')) {
        missedAck = true;
        return "drop";
      }
    },
  });
  try {
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    proxy.routeRelayTo(relay.baseUrl);
    const signIn = (userId: string) =>
      seedCloudCredentials(workspace, {
        serverUrl: proxy.origin,
        relayUrl: proxy.origin,
        userId,
        token: "test:" + userId,
      });
    await signIn(OWNER);
    await writeWorkspaceFiles(workspace, [
      { path: PRIVATE_FILE, contents: `# Plans\n\n${canaries.file}\n` },
    ]);
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launch();
    let page = desktop.page;
    await page.getByRole("button", { name: "Open an existing folder" }).click();
    await expect(
      page.getByRole("button", { name: "New canvas", exact: true }).first(),
    ).toBeVisible();
    const { workspaceId } = await activeWorkspace(page, workspace.rootPath);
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

    const seeded =
      await test.step("Create the Requests list, a private row and its form from the CLI", async () => {
        const definition = datasetDefinitionFromDrafts({
          name: LIST,
          schemaPath: `${LIST}/schema.sql`,
          operationsPath: `${LIST}/operations.js`,
          fields: [
            { name: "Name", type: "text", required: false, unique: false },
            { name: "Request", type: "text", required: false, unique: false },
          ],
        });
        definition.tables[0]!.name = canaries.table;
        expect(await cli("dataset", "create", { definition })).toMatchObject({ kind: "approved" });
        const datasetPath = `${LIST}/dataset.json`;
        const { dataset } = await cli<{
          dataset: {
            revision: number;
            revisionSha256: string;
            tables: Array<{ tableId: string; fields: Array<{ fieldId: string; name: string }> }>;
            operations: Array<{ operationId: string; name: string; fieldIds: string[] }>;
          };
        }>("dataset", "describe", { datasetPath });
        const pinned = {
          datasetPath,
          revision: dataset.revision,
          revisionSha256: dataset.revisionSha256,
        };
        const op = (name: string) => dataset.operations.find((entry) => entry.name === name)!;
        const field = (name: string) =>
          dataset.tables[0]!.fields.find((entry) => entry.name === name)!.fieldId;
        await cli("dataset", "invoke", {
          ...pinned,
          operationId: op("records.create").operationId,
          input: { values: { [field("Name")]: canaries.row, [field("Request")]: canaries.row } },
          idempotencyKey: `private-${tag}`,
        });
        expect(
          await cli("dataset", "createForm", {
            ...pinned,
            tableId: dataset.tables[0]!.tableId,
            createOperationId: op("records.create").operationId,
            appRoot: APP,
            title: "Request form",
            fieldIds: [field("Name"), field("Request")],
          }),
        ).toMatchObject({ kind: "form-created" });
        // Exercise an actual edit. This code runs with the visitor's app channel, including all normal permission checks.
        await appendFile(
          join(workspace.rootPath, APP, "frontend.js"),
          `
window.addEventListener("message",event=>{
  if(event.data?.kind!=="dohc-app-channel" || event.source!==parent)return;
  const port=event.ports[0];
  const check=document.createElement("button");
  check.textContent="Check list access";
  check.onclick=()=>port.postMessage({id:"list-check",op:"backend.invoke",operation:"records.list",input:{limit:1},idempotencyKey:"read-1"});
  port.addEventListener("message",({data})=>{
    if(data.id==="list-check") check.textContent=data.ok===false?"List is private":"List is readable";
  });
  document.body.append(check);
});`,
        );
        return { pinned, readOperationId: op("records.list").operationId };
      });

    /** How many of the owner's records hold `text`, read through the list's own read action. */
    const ownerCount = async (text: string) => {
      const { dataset: current } = await cli<{
        dataset: { revision: number; revisionSha256: string };
      }>("dataset", "describe", { datasetPath: seeded.pinned.datasetPath });
      const listed = await cli("dataset", "invoke", {
        datasetPath: seeded.pinned.datasetPath,
        revision: current.revision,
        revisionSha256: current.revisionSha256,
        operationId: seeded.readOperationId,
        input: { limit: 100 },
        idempotencyKey: `read-${randomBytes(6).toString("hex")}`,
      });
      return JSON.stringify(listed).split(text).length - 1;
    };

    // --- Canvas helpers --------------------------------------------------
    const showCanvas = async (name: string) => {
      const tab = page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name, exact: true });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-current", "page");
    };
    const addFromLibrary = async (query: string, entry: RegExp) => {
      await page.getByRole("button", { name: "Add", exact: true }).click();
      const search = page.getByLabel("Search library");
      await search.fill(query);
      await page.getByRole("button", { name: entry }).click();
      await expect(search).toBeHidden();
    };
    const widget = (kind: "app" | "table") =>
      page.locator(`article[data-cv-kind="${kind}"]`).filter({ visible: true });
    const publishDialog = () => page.getByRole("dialog", { name: "Publish app", exact: true });
    const closePanel = async () => {
      await publishDialog().getByRole("button", { name: "Close", exact: true }).click();
      await expect(publishDialog()).toBeHidden();
    };
    const quitOwner = async () => {
      // An open canvas app does not block quitting.
      await expect(widget("app").getByTestId("app-view-webview")).toHaveCount(1);
      const owner = desktop!;
      const child = owner.app.process();
      await owner.app.evaluate(({ app }) => app.quit());
      await expect.poll(() => child.exitCode, { timeout: DESKTOP_CLOSE_GRACE_MS }).toBe(0);
      await owner.close();
      desktop = null;
    };
    const openPublish = async () => {
      await page.getByRole("button", { name: "Fit to canvas" }).click();
      await widget("app").getByRole("button", { name: "Widget settings" }).click();
      await page.getByRole("menuitem", { name: "Publish app", exact: true }).click();
      await expect(publishDialog()).toBeVisible();
      return publishDialog();
    };

    // --- Relay and visitor checks ------------------------------------------
    const relayDirs = [dirname(relay.dbPath), `${dirname(relay.dbPath)}-deployment`];
    /** Every byte the relay keeps, database and deployment, as text. */
    const relayBytes = async () => {
      const parts: string[] = [];
      for (const dir of relayDirs)
        for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }))
          if (entry.isFile())
            parts.push(
              (
                await readFile(join(entry.parentPath, entry.name)).catch(() => Buffer.alloc(0))
              ).toString("latin1"),
            );
      return parts.join("\n");
    };
    const privateMarks = () => [
      canaries.row,
      canaries.file,
      canaries.room,
      ...privateIds,
      "canvas.dohc.json",
      "plans.md",
      workspaceId,
      workspace.rootPath,
      JSON.stringify(workspace.rootPath).slice(1, -1),
      workspace.rootPath.replaceAll("\\", "/"),
    ];
    const expectNothingPrivateIn = (where: string, text: string) => {
      for (const mark of privateMarks()) expect(text, `${where} holds ${mark}`).not.toContain(mark);
    };
    /** What each visitor's browser sent and received, checked for private data afterwards. */
    const traffic: (string | Promise<string>)[] = [];
    const visitor = async () => {
      const guest = await shared!.browser.newPage();
      guest.on("pageerror", (error) => shared!.failures.push(error.message));
      guest.on("request", (request) =>
        traffic.push(`${request.method()} ${request.url()}\n${request.postData() ?? ""}`),
      );
      guest.on("response", (response) => {
        traffic.push(`${response.status()} ${response.url()}`);
        traffic.push(
          response.text().then(
            async (body) => {
              // The public viewer knows the layout filename. Only omit a script when
              // its bytes match our own built asset, so dynamic responses stay covered.
              const url = new URL(response.url());
              const asset = /^\/s\/assets\/([\w.-]+\.js)$/u.exec(url.pathname)?.[1];
              if (
                asset &&
                url.origin === sharedDatasetViewerOrigin &&
                body.includes("canvas.dohc.json")
              ) {
                const file = join(
                  desktopRoot,
                  "../../services/share-web/viewer/dist/assets",
                  asset,
                );
                if (body === (await readFile(file, "utf8").catch(() => null))) return "";
              }
              return body;
            },
            () => "",
          ),
        );
      });
      return guest;
    };
    const formOf = (guest: Page) => guest.frameLocator("iframe");
    const fill = async (form: ReturnType<typeof formOf>, name: string) => {
      await form.getByRole("textbox", { name: "Name", exact: true }).fill(name);
      await form.getByRole("textbox", { name: "Request", exact: true }).fill("Two tables, please");
    };
    const submitAs = async (appUrl: string, name: string) => {
      const guest = await visitor();
      await openAppLink(guest, appUrl);
      const form = formOf(guest);
      await fill(form, name);
      await form.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("Response received.");
      return guest;
    };
    const listShows = async (table: Locator, text: string) =>
      expect(table).toContainText(text, { timeout: 30_000 });

    const { shop, fair, room } =
      await test.step("Place the same list on Shop and Print fair, with the app, a file and Room on Shop", async () => {
        const shop = await createCanvas(page);
        await addFromLibrary(LIST, /^Add Requests .+, table/);
        await addFromLibrary(APP, new RegExp(`^Add .+, app, ${APP}$`));
        const app = widget("app");
        await expect(app.getByTestId("app-access")).toContainText("Add records to Requests");
        await expect(app.getByTestId("app-view-webview")).toHaveCount(0);
        await page.getByRole("button", { name: "Fit to canvas" }).click();
        await page.screenshot({ path: info.outputPath("first-open.png") });
        await app.getByRole("button", { name: "Allow and open" }).click();
        await expect(app.getByTestId("app-view-webview")).toHaveCount(1);
        await expect(page.getByTestId("app-publication-dialog")).toHaveCount(0);
        await app.getByRole("button", { name: "Widget settings" }).click();
        await page.getByRole("menuitem", { name: "App access" }).click();
        await expect(page.getByTestId("app-publication-dialog")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("app-publication-dialog")).toBeHidden();
        await app.getByRole("button", { name: "Widget settings" }).click();
        await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
        await expect(app).toHaveCount(0);
        await page
          .getByTestId("workspace-shell-notice")
          .getByRole("button", { name: "Undo" })
          .click();
        await expect(app.getByTestId("app-view-webview")).toHaveCount(1);
        await expect(page.getByTestId("app-publication-dialog")).toHaveCount(0);
        await addFromLibrary("plans.md", /^Add plans\.md, file/);
        if (!(await page.locator('article[data-cv-kind="room"]:visible').count()))
          await addFromLibrary("Room", /^Room/);
        const folder = (await readdir(workspace.rootPath)).find((name) =>
          name.startsWith("canvas-"),
        )!;
        const layout = JSON.parse(
          await readFile(join(workspace.rootPath, folder, "canvas.dohc.json"), "utf8"),
        );
        privateIds.push(layout.id, layout.roomId, layout.channelName);
        await runDohcCli(workspace, ["chat", "post", layout.channelName, "--", canaries.room]);
        await expect(widget("table")).toContainText(canaries.row);
        const fair = await createCanvas(page);
        await addFromLibrary(LIST, /^Add Requests .+, table/);
        await expect(widget("table")).toContainText(canaries.row);
        await expect(widget("app")).toHaveCount(0);
        await showCanvas(shop);
        return { shop, fair, room: { wireId: layout.roomId as string, folder } };
      });

    await test.step("Closing the review publishes nothing", async () => {
      const dialog = await openPublish();
      await expect(dialog.getByRole("button", { name: "Copy app link" })).toHaveCount(0);
      await closePanel();
      expectNothingPrivateIn("relay", await relayBytes());
    });

    const appUrl = await test.step("Review and publish the app, then copy its link", async () => {
      const dialog = await openPublish();
      // The review names the server, the list and exactly the fields a visitor fills in.
      await expect(dialog).toContainText(new URL(proxy.origin).host);
      await expect(dialog).toContainText(LIST);
      await expect(dialog).toContainText("Name");
      await expect(dialog).toContainText("Request");
      expectNothingPrivateIn("review", await dialog.innerText());
      await page.screenshot({ path: info.outputPath("1-review.png") });
      await dialog.getByRole("button", { name: "Publish app", exact: true }).click();
      await expect(dialog.getByText(/Publishing was interrupted/)).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Copy app link" })).toHaveCount(0);
      await closePanel();
      await openPublish();
      await dialog.getByRole("button", { name: "Publish app", exact: true }).click();
      const url = await copyAppLink(info, desktop!.app, dialog);
      const registrations = writes
        .filter((request) => request.startsWith("/sync/workspaces\n"))
        .map((request) => JSON.parse(request.split("\n")[1]!).deploymentId);
      expect(registrations).toHaveLength(2);
      expect(new Set(registrations).size).toBe(1);
      const registry = JSON.parse(
        await readFile(join(workspace.homeDir, "dohc-workspaces.json"), "utf8"),
      ) as { workspaces: RegistryEntry[] };
      const home = registry.workspaces.find((entry) => entry.workspaceId === workspaceId);
      expect(home?.remote).toBeUndefined();
      expect(home?.pausedRemote).toBeUndefined();
      expect(() => assertPrivateRoom(testRoomHome(home ?? null), room)).not.toThrow();
      expect(() =>
        assertPrivateRoom(
          { remote: { ownerUserId: OWNER, serverUrl: proxy.origin }, roster: null },
          room,
        ),
      ).toThrow();
      await expect(dialog.getByRole("button", { name: "End link", exact: true })).toBeVisible();
      await closePanel();
      return url;
    });

    await test.step("An outsider submits, and both placements of the list show it", async () => {
      const name = `Outsider ${tag}`;
      const guest = await submitAs(appUrl, name);
      await listShows(widget("table"), name);
      await showCanvas(fair);
      await listShows(widget("table"), name);
      await page.screenshot({ path: info.outputPath("fair.png") });
      await expect.poll(() => missedAck).toBe(true);
      // Non-breaking schema edits (adding an optional field) succeed without ending the link.
      await widgetMenu(widget("table"), "Fields and names");
      const fields = page.getByRole("dialog", { name: "Fields and names" });
      await fields.getByRole("textbox", { name: "Name", exact: true }).fill("Status");
      await fields.getByRole("button", { name: "Add field", exact: true }).click();
      await expect(fields).toBeHidden();
      await expect(widget("table")).toContainText("Status");
      // The link keeps the form it published: a new visitor sees the same fields, without Status.
      // An answer sent after this arrives in the step below, once the owner's computer is back.
      const next = await visitor();
      await openAppLink(next, appUrl);
      await expect(
        formOf(next).getByRole("textbox", { name: "Request", exact: true }),
      ).toBeVisible();
      await expect(formOf(next).getByLabel("Status", { exact: true })).toHaveCount(0);
      await next.screenshot({ path: info.outputPath("form-after-field.png") });
      await next.close();
      // Breaking schema edits (removing a field the published form collects) are refused before writing revision files.
      const before = await readdir(join(workspace.rootPath, LIST), { recursive: true });
      await widgetMenu(widget("table"), "Fields and names");
      await expect(fields).toBeVisible();
      await fields.getByLabel("Change").selectOption("removeField");
      await fields.getByLabel("Field").selectOption({ label: "Request" });
      await fields.getByRole("button", { name: "Remove field", exact: true }).click();
      await expect(fields.getByRole("alert")).toContainText(
        /Cannot remove Request.*Published apps/i,
      );
      await page.screenshot({ path: info.outputPath("blocked-field.png") });
      await fields.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(fields).toBeHidden();
      expect(await readdir(join(workspace.rootPath, LIST), { recursive: true })).toEqual(before);
      await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: /Published apps.*Check delivery/ }).click();
      const delivery = page.getByRole("dialog", { name: "Published apps", exact: true });
      await delivery.getByRole("button", { name: /Check delivery/ }).click();
      await expect(delivery.getByRole("button", { name: "Retry delivery" })).toBeInViewport({
        ratio: 1,
      });
      await delivery.screenshot({ path: info.outputPath("interrupted-delivery.png") });
      const attempts = () => writes.filter((write) => write.includes('"expectedVersion"')).length;
      const beforeRetry = attempts();
      loseAck = false;
      await delivery.getByRole("button", { name: "Retry delivery" }).click();
      await expect.poll(attempts).toBeGreaterThan(beforeRetry);
      await expect(delivery.getByText(/Delivery paused/)).toHaveCount(0);
      await delivery.getByRole("button", { name: "Back to published apps" }).click();
      await expect(
        delivery.getByRole("button", { name: new RegExp(`${APP}.*Published`) }),
      ).toBeVisible();
      await delivery.getByRole("button", { name: "Back to Settings" }).click();
      await page
        .getByRole("dialog", { name: "Settings", exact: true })
        .getByRole("button", { name: "Close", exact: true })
        .click();
      expect(await ownerCount(name)).toBe(1);
      await showCanvas(shop);
      await expect.poll(() => ownerCount(name), { timeout: 30_000 }).toBe(1);

      await formOf(guest).getByRole("button", { name: "Check list access" }).click();
      await expect(formOf(guest).getByText("List is private")).toBeVisible();
      await guest.screenshot({ path: info.outputPath("submitted.png") });
      await guest.close();
      // The home itself was never registered.
      const owned = await relayJson(relay!.baseUrl, token, "/sync/account/workspaces");
      expect(owned.status).toBe(200);
      expect(JSON.parse(owned.body).workspaces).toEqual([]);
      const stored = await relayBytes();
      // The scan reads where the relay keeps accepted responses; nothing private sits beside them.
      expect(stored).toContain(name);
      expectNothingPrivateIn("relay", stored);
    });

    const offlineName = `Offline ${tag}`;
    await test.step("A visitor submits while the owner's computer is off", async () => {
      await quitOwner();
      await (await submitAs(appUrl, offlineName)).close();
    });
    await test.step("Only the publishing account receives the submission once on reopening", async () => {
      const name = offlineName;
      await signIn("another-account");
      desktop = await launch();
      page = desktop.page;
      await waitForCliEndpoint(workspace.homeDir);
      await showCanvas(shop);
      const dialog = await openPublish();
      await expect(dialog.getByText(/current account/)).toBeVisible();
      await expect(dialog.getByRole("button", { name: /Copy app link|End link/ })).toHaveCount(0);
      expect(await ownerCount(name)).toBe(0);
      await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
      // This account's own server stays filled in, with Drive one step away.
      await expect(dialog.getByLabel("Server address")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Use dohc Drive instead" })).toBeVisible();
      await page.screenshot({ path: info.outputPath("sign-in.png") });
      await closePanel();
      await quitOwner();
      await signIn(OWNER);
      desktop = await launch();
      page = desktop.page;
      await waitForCliEndpoint(workspace.homeDir);
      await expect(
        page.getByRole("navigation", { name: "Open canvases" }).getByRole("button"),
      ).toHaveCount(2);
      await expect
        .poll(() => writes.filter((write) => write.includes('"expectedVersion"')).length)
        .toBeGreaterThanOrEqual(3);
      await showCanvas(shop);
      await listShows(widget("table"), name);
      await expect.poll(() => ownerCount(name), { timeout: 30_000 }).toBe(1);
      expect(await ownerCount(`Outsider ${tag}`)).toBe(1);
      await showCanvas(fair);
      await listShows(widget("table"), name);
      await showCanvas(shop);
    });

    await test.step("Updating the published form in place keeps the same link URL", async () => {
      await appendFile(
        join(workspace.rootPath, APP, "frontend.js"),
        `\n(() => { const note = document.createElement("p"); note.textContent = "Updated form v2"; document.body.prepend(note); })();\n`,
      );
      const dialog = await openPublish();
      await expect(
        dialog.getByRole("button", { name: "Update published app", exact: true }),
      ).toBeVisible();
      loseUpdateReply = true;
      await dialog.getByRole("button", { name: "Update published app", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Review again" })).toBeVisible();
      expect(loseUpdateReply).toBe(false);
      const duringRetry = await visitor();
      await openAppLink(duringRetry, appUrl);
      await expect(formOf(duringRetry).getByText("Updated form v2")).toBeVisible();
      await duringRetry.close();
      await dialog.getByRole("button", { name: "Review again" }).click();
      await dialog.getByRole("button", { name: "Update published app", exact: true }).click();
      await expect(
        dialog.getByRole("button", { name: "Update published app", exact: true }),
      ).toHaveCount(0);
      const updatedUrl = await copyAppLink(info, desktop!.app, dialog);
      expect(updatedUrl).toBe(appUrl);
      await closePanel();

      const updatedVisitor = await visitor();
      await openAppLink(updatedVisitor, appUrl);
      await expect(formOf(updatedVisitor).getByText("Updated form v2")).toBeVisible();
      await updatedVisitor.close();
    });

    await test.step("Ending the link stops an open visitor and a new one, and keeps the list", async () => {
      // A visitor who opened the form before the link ended.
      const loaded = await visitor();
      await openAppLink(loaded, appUrl);
      const form = formOf(loaded);
      await expect(form.getByRole("button", { name: "Submit", exact: true })).toBeEnabled();

      const dialog = await openPublish();
      await expect(dialog.getByRole("button", { name: "Copy app link" })).toBeVisible();
      await dialog.getByRole("button", { name: "End link", exact: true }).click();
      await page.screenshot({ path: info.outputPath("2-end-link.png") });
      await dialog.getByRole("button", { name: "Confirm end", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Copy app link" })).toHaveCount(0);
      await expect(dialog.getByRole("status")).toContainText("Link ended.");
      await closePanel();

      // The open page may already say the link ended. If it still offers the form, sending fails.
      const late = `After end ${tag}`;
      if (
        await form
          .getByRole("button", { name: "Submit", exact: true })
          .isEnabled()
          .catch(() => false)
      ) {
        await fill(form, late);
        await form.getByRole("button", { name: "Submit", exact: true }).click();
        const status = form.getByRole("status");
        await expect(status).not.toHaveText(/^$|^Sending your response/, { timeout: 45_000 });
        await expect(status).not.toHaveText("Response received.");
      }
      await expect(loaded.getByText("This app session ended. Reopen the share link.")).toBeVisible({
        timeout: 45_000,
      });
      await loaded.screenshot({ path: info.outputPath("3-loaded-visitor.png") });
      await loaded.close();

      const fresh = await visitor();
      await fresh.goto(appUrl);
      await expect(fresh.getByText("This link isn't available.")).toBeVisible();
      await expect(fresh.getByRole("button", { name: "Open app", exact: true })).toHaveCount(0);
      await fresh.close();

      // The app, the list and what visitors sent before stay on this computer.
      await expect(widget("app")).toBeVisible();
      await listShows(widget("table"), `Outsider ${tag}`);
      await listShows(widget("table"), canaries.row);
      const stored = await relayBytes();
      expect(stored).not.toContain(late);
      expectNothingPrivateIn("relay", stored);
      expect(await ownerCount(late)).toBe(0);
    });

    // Checked last, after every later step gave delivery time to repeat: each response arrived once.
    expect(await ownerCount(`Outsider ${tag}`)).toBe(1);
    expect(await ownerCount(`Offline ${tag}`)).toBe(1);
    expectNothingPrivateIn("visitor traffic", (await Promise.all(traffic)).join("\n"));
    expectNothingPrivateIn("desktop writes", writes.join("\n"));
    expect(shared.failures).toEqual([]);
    expect(desktop!.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    await quitOwner();
  } catch (error) {
    if (relay)
      await info.attach("relay logs", {
        body: JSON.stringify(relay.diagnostics()),
        contentType: "application/json",
      });
    throw error;
  } finally {
    try {
      await shared?.close();
    } finally {
      try {
        await proxy.close();
        await relay?.stop();
      } finally {
        await cleanupDesktopWorkspace(desktop, workspace);
      }
    }
  }
});
