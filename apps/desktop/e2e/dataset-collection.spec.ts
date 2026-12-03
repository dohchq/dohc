import { activityPin, settingsNavPin, editorTabTestId } from "../src/testPins";
import { expect, test } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetSchemaChange } from "../src/workspaces/datasetSchemaChanges";
import {
  collectionCommand,
  createRecord,
  editCell,
  fieldCells,
  openCreatedForm,
  typeRecords,
} from "./helpers/dataCollection";
import { waitForVisibleAnimations } from "./helpers/animations";
import { assertDesktopEngineHealthy, launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openChatsView,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  showExplorerFiles,
} from "./helpers/workspace";

test("@dataset-collection owner creates a Collection and form, submits, edits, and undoes from history after restart", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const context = await browser.newContext();
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const dialog = page.getByTestId("new-collection-dialog");
    await dialog.getByLabel("Collection name").fill("Registrations");
    await dialog.getByRole("button", { name: "Rules for Name" }).click();
    await dialog.getByLabel("Require Name").check();
    await dialog.getByTestId("new-collection-create").click();
    await expect(dialog).toBeHidden();
    const collection = page.getByRole("region", { name: "Registrations", exact: true });
    await expect(
      collection.getByRole("button", { name: "New record", exact: true }).first(),
    ).toBeVisible();
    await (await collectionCommand(collection, "Create form")).click();
    const formDialog = page.getByTestId("create-dataset-form-dialog");
    await formDialog.getByRole("button", { name: "Create form", exact: true }).click();
    await expect(formDialog).toBeHidden();
    await openCreatedForm(collection, "registrations-form");
    await page.getByRole("button", { name: "Review and open app", exact: true }).click();
    const publication = page.getByTestId("app-publication-dialog");
    await expect(publication.getByTestId("app-publication-approve")).toBeEnabled();
    await publication.getByTestId("app-publication-approve").click();
    await expect(publication).toBeHidden();
    const local = await page.evaluate(
      async (workspaceId) =>
        window.dohcDesktop!.publishOwnerApp({
          workspaceId,
          appRoot: "registrations-form",
          action: "listLocal",
        }),
      workspaceId,
    );
    if (local.kind !== "localListed" || !local.publications[0])
      throw Error("Expected approved form.");
    const launched = await page.evaluate(
      async (input) => window.dohcDesktop!.publishOwnerApp({ ...input, action: "launchLocal" }),
      { workspaceId, publicationId: local.publications[0].publicationId },
    );
    if (launched.kind !== "localLaunched") throw Error("Expected local app URL.");
    const participant = await context.newPage();
    await participant.goto(launched.url);
    const form = participant.frameLocator("iframe");
    await form.getByLabel("Name", { exact: false }).fill("Synthetic participant");
    await form.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(form.getByRole("status")).toHaveText("Response received.");
    const listed = await page.evaluate(
      async (workspaceId) => window.dohcDesktop!.dataset({ workspaceId, action: "list" }),
      workspaceId,
    );
    if (listed.kind !== "list" || listed.datasets.length !== 1)
      throw Error("Expected one Collection.");
    const dataset = listed.datasets[0]!;
    const table = dataset.tables[0]!;
    const path = `tab://data-collection/${encodeURIComponent(dataset.datasetPath!)}/${table.tableId}`;
    await page.getByTestId(editorTabTestId(path)).click();
    await (await collectionCommand(collection, "Refresh")).click();
    await expect(await fieldCells(collection, "Name")).toHaveText("Synthetic participant");
    await editCell(collection, await fieldCells(collection, "Name"), "Reviewed participant");
    await expect(await fieldCells(collection, "Name")).toHaveText("Reviewed participant");
    await collection.getByRole("button", { name: "Undo last edit" }).click();
    await expect(await fieldCells(collection, "Name")).toHaveText("Synthetic participant");
    const operationId = dataset.operations.find(
      (operation) => operation.kind === "read",
    )!.operationId;
    const request = {
      action: "invoke" as const,
      workspaceId,
      datasetPath: dataset.datasetPath!,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId,
      input: { limit: 50 },
      idempotencyKey: "agent-read",
    };
    const read = await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "dataset",
        args: { cwd: workspace.rootPath, actor: "agent", request },
      },
      { stateDir: workspace.homeDir },
    );
    expect(JSON.stringify(read)).toContain("Synthetic participant");
    await page.screenshot({ path: test.info().outputPath("collection-light.png") });
    await editCell(collection, await fieldCells(collection, "Name"), "Reviewed before restart");
    await expect(await fieldCells(collection, "Name")).toHaveText("Reviewed before restart");
    const edited = await page.evaluate(
      async (request) => window.dohcDesktop!.dataset(request),
      request,
    );
    expect(JSON.stringify(edited)).toContain("Reviewed before restart");
    assertDesktopEngineHealthy(desktop.logs);
    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
    const restored = await desktop.page.evaluate(
      async (request) => window.dohcDesktop!.dataset(request),
      request,
    );
    expect(restored).toEqual(edited);
    await desktop.page.getByTestId(editorTabTestId(path)).click();
    const reopened = desktop.page.getByRole("region", { name: "Registrations", exact: true });
    await expect(await fieldCells(reopened, "Name")).toHaveText("Reviewed before restart");
    await expect(reopened.getByRole("button", { name: "Undo last edit" })).toHaveCount(0);
    await (await collectionCommand(reopened, "History")).click();
    const history = desktop.page.getByRole("dialog", { name: "Collection history", exact: true });
    const latest = history.locator("details").first();
    await latest.locator(":scope > summary").click();
    await expect(latest.getByText('"Synthetic participant"', { exact: true })).toBeVisible();
    await desktop.page.screenshot({ path: test.info().outputPath("collection-durable-undo.png") });
    await latest.getByRole("button", { name: "Undo edit", exact: true }).click();
    await expect(await fieldCells(reopened, "Name")).toHaveText("Synthetic participant");
    await history.getByRole("button", { name: "Close", exact: true }).click();
    await expect(history).toBeHidden();
    await expect(await fieldCells(reopened, "Name")).toHaveText("Synthetic participant");
    const reversed = await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "dataset",
        args: { cwd: workspace.rootPath, actor: "agent", request },
      },
      { stateDir: workspace.homeDir },
    );
    expect(JSON.stringify(reversed)).toContain("Synthetic participant");
    expect(JSON.stringify(reversed)).not.toContain("Reviewed before restart");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await context.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@dataset-collection owner changes fields, archives, restores, and exports through the desktop", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Equipment");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const collection = page.getByRole("region", { name: "Equipment", exact: true });
    await createRecord(collection, "Camera");
    await expect(await fieldCells(collection, "Name")).toHaveText("Camera");
    await collection.getByRole("button", { name: "Open Camera", exact: true }).click();
    const record = collection.getByRole("complementary", { name: "Camera", exact: true });
    await expect(record.getByRole("heading", { name: "Camera", exact: true })).toBeVisible();
    await expect(await fieldCells(collection, "Name")).toHaveText("Camera");
    await page.screenshot({ path: test.info().outputPath("record-panel-light.png") });
    // The panel took focus when it opened, so Escape closes it.
    await page.keyboard.press("Escape");
    await expect(record).toBeHidden();
    await (await collectionCommand(collection, "Views")).click();
    const views = page.getByRole("region", { name: "Collection views" });
    await views.getByRole("button", { name: "Create view", exact: true }).click();
    await views.getByLabel("View name").fill("Cameras");
    await views.getByLabel("View search").fill("Camera");
    await views.getByRole("button", { name: "Save view", exact: true }).click();
    await expect(views.getByRole("button", { name: "Edit view Cameras" })).toBeVisible();
    await views.getByRole("button", { name: "Done", exact: true }).click();
    await expect(
      collection
        .getByTestId("collection-view-switcher")
        .getByRole("button", { name: "Cameras", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(await fieldCells(collection, "Name")).toHaveText("Camera");
    await (await collectionCommand(collection, "Fields and names")).click();
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Name", { exact: true }).fill("Location");
    await fields.getByRole("button", { name: "Review change", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Review Collection change" });
    await expect(review.getByRole("region", { name: "Field changes" })).toContainText("Location");
    await page.screenshot({ path: test.info().outputPath("collection-change-review.png") });
    await review
      .getByRole("checkbox", { name: "I reviewed this change and its effect on existing data" })
      .check();
    await review.getByRole("button", { name: "Approve change" }).click();
    await expect(review).toBeHidden();
    await expect(await fieldCells(collection, "Location")).toBeVisible();
    await expect(await fieldCells(collection, "Name")).toHaveText("Camera");
    await expect(collection.getByRole("menu")).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"] as const) {
      await page.getByTestId(activityPin("settings")).click();
      await page.getByTestId(settingsNavPin("appearance")).click();
      await page
        .getByRole("radiogroup", { name: "Theme" })
        .getByRole("radio", { name: theme === "light" ? "Light" : "Dark" })
        .click();
      await page.getByRole("button", { name: "Close settings", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await waitForVisibleAnimations(page);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await page.screenshot({ path: test.info().outputPath(`collection-management-${theme}.png`) });
    }
    await collection.getByRole("button", { name: "Manage Collection", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(
      collection.getByRole("menuitem", { name: "Fields and names", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(fields.getByLabel("Name", { exact: true })).toBeFocused();
    await fields.getByRole("button", { name: "Cancel", exact: true }).click();
    await (await collectionCommand(collection, "Archive")).click();
    const archive = page.getByRole("dialog", { name: "Archive Equipment?" });
    await archive.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Equipment is archived" })).toBeVisible();
    await page.getByRole("button", { name: "Restore Collection", exact: true }).click();
    await expect(await fieldCells(collection, "Name")).toHaveText("Camera");
    const listed = await page.evaluate(
      async (workspaceId) => window.dohcDesktop!.dataset({ workspaceId, action: "list" }),
      workspaceId,
    );
    if (listed.kind !== "list" || !listed.datasets[0])
      throw Error("Expected the restored Collection.");
    const savePath = join(workspace.baseDir, "equipment.dohc-recovery");
    const result = await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "dataset",
        args: {
          cwd: workspace.rootPath,
          actor: "agent",
          request: {
            action: "export",
            workspaceId,
            datasetPath: listed.datasets[0].datasetPath!,
            savePath,
          },
        },
      },
      { stateDir: workspace.homeDir },
    );
    expect(result).toMatchObject({ kind: "exported", savedPath: savePath });
    expect((await readFile(savePath)).byteLength).toBeGreaterThan(4096);
    await (await collectionCommand(collection, "Archive")).click();
    await page
      .getByRole("dialog", { name: "Archive Equipment?" })
      .getByRole("button", { name: "Archive", exact: true })
      .click();
    await page.getByRole("button", { name: "Delete permanently…", exact: true }).click();
    const deletion = page.getByRole("dialog", { name: "Delete Equipment permanently?" });
    await expect(deletion).toContainText("This cannot be undone on this host.");
    await expect(deletion).toContainText("A recovery file can restore it on another host.");
    await expect(
      deletion.getByRole("button", { name: "Save recovery file", exact: true }),
    ).toBeFocused();
    await expect(deletion.getByText(/The host needs this workspace's identity/)).toBeHidden();
    await deletion.getByRole("button", { name: "Details", exact: true }).click();
    await expect(deletion.getByText(/The host needs this workspace's identity/)).toContainText(
      "The host needs this workspace's identity and must never have stored or deleted this Collection.",
    );
    await expect(
      deletion.getByRole("button", { name: "Hide details", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(deletion).toContainText(
      `The ${dirname(listed.datasets[0].datasetPath!)} folder and its files stay in Files.`,
    );
    await deletion
      .getByRole("checkbox", { name: "I understand this deletion cannot be undone." })
      .check();
    await deletion.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await expect(deletion).toBeHidden();
    const remaining = await page.evaluate(
      async (workspaceId) =>
        window.dohcDesktop!.dataset({ workspaceId, action: "list", includeArchived: true }),
      workspaceId,
    );
    expect(remaining).toMatchObject({ kind: "list", datasets: [] });
    expect((await readFile(savePath)).byteLength).toBeGreaterThan(4096);
    assertDesktopEngineHealthy(desktop.logs);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@dataset-collection a deleted Collection leaves every list, and its files coming back from the trash bring back every record", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Registration");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const collection = page.getByRole("region", { name: "Registration", exact: true });
    for (const name of ["Ada", "Grace"]) {
      await createRecord(collection, name);
      await expect((await fieldCells(collection, "Name")).filter({ hasText: name })).toBeVisible();
    }
    await typeRecords(collection, ["Hedy", "Joan", "Katherine"]);
    for (const name of ["Hedy", "Joan", "Katherine"])
      await expect((await fieldCells(collection, "Name")).filter({ hasText: name })).toBeVisible();
    await expect(await fieldCells(collection, "Name")).toHaveCount(5);
    const listed = async () => {
      const result = await page.evaluate(
        async (workspaceId) => window.dohcDesktop!.dataset({ workspaceId, action: "list" }),
        workspaceId,
      );
      if (result.kind !== "list") throw Error("Expected the Collections list.");
      return result.datasets;
    };
    const cliListed = async () =>
      JSON.stringify(
        await sendCliRequest(
          {
            protocolVersion: CLI_PROTOCOL_VERSION,
            verb: "dataset",
            args: {
              cwd: workspace.rootPath,
              actor: "agent",
              request: { action: "list", workspaceId },
            },
          },
          { stateDir: workspace.homeDir },
        ),
      );
    const [dataset] = await listed();
    if (!dataset?.datasetPath) throw Error("Expected the new Collection to have its dataset.json.");
    const folder = dirname(dataset.datasetPath);
    expect(folder).not.toBe(".");
    expect(await cliListed()).toContain(dataset.datasetId);
    const home = page.getByTestId("explorer-home").getByRole("region", { name: "Collections" });
    await openExplorerHome(page);
    await expect(home.getByText("Registration", { exact: true })).toBeVisible();

    const saved = new Map<string, Buffer>();
    for (const entry of await readdir(join(workspace.rootPath, folder), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile())
        saved.set(
          join(entry.parentPath, entry.name),
          await readFile(join(entry.parentPath, entry.name)),
        );
    }
    await showExplorerFiles(page);
    await explorerRow(page, folder).click();
    await explorerRow(page, folder).press("Delete");
    await expect(explorerRow(page, folder)).toHaveCount(0);
    await openExplorerHome(page);
    await expect(home.getByText("Registration", { exact: true })).toHaveCount(0);
    await expect.poll(async () => (await listed()).length).toBe(0);
    const cliAfterDelete = await cliListed();
    expect(cliAfterDelete).toContain('"kind":"list"');
    expect(cliAfterDelete).not.toContain(dataset.datasetId);

    // Putting the files back is what restoring them from the trash does.
    for (const [path, bytes] of saved) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    }
    await expect
      .poll(async () => (await listed()).map((entry) => entry.datasetPath))
      .toEqual([dataset.datasetPath]);
    await expect(home.getByText("Registration", { exact: true })).toBeVisible();
    expect(await cliListed()).toContain(dataset.datasetId);
    const operationId = dataset.operations.find(
      (operation) => operation.kind === "read",
    )?.operationId;
    if (!operationId) throw Error("Expected the Collection to have a read action.");
    const read = await page.evaluate(async (request) => window.dohcDesktop!.dataset(request), {
      action: "invoke" as const,
      workspaceId,
      datasetPath: dataset.datasetPath,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId,
      input: { limit: 50 },
      idempotencyKey: "read-after-restore",
    });
    expect(JSON.stringify(read)).toContain("Ada");
    expect(JSON.stringify(read)).toContain("Grace");
    assertDesktopEngineHealthy(desktop.logs);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@dataset-collection Apply on a chat's change card gives the Collection the field its files add, and its table beside the chat shows it", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await waitForCliEndpoint(workspace.homeDir);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Volunteers");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const table = page.getByRole("region", { name: "Volunteers", exact: true });
    await expect(table.getByRole("columnheader").filter({ hasText: "Name" })).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("create-editor-group-right").click();
    await expect(page.getByRole("region", { name: "Editor group 2", exact: true })).toBeVisible();
    const volunteers = async () => {
      const listed = await page.evaluate(
        async (id) => window.dohcDesktop!.dataset({ workspaceId: id, action: "list" }),
        workspaceId,
      );
      const found =
        listed.kind === "list"
          ? listed.datasets.find((entry) => entry.name === "Volunteers" && entry.datasetPath)
          : undefined;
      if (!found?.datasetPath) throw Error("Expected the Volunteers Collection.");
      return {
        ...found,
        datasetPath: found.datasetPath,
        fields: found.tables[0]!.fields.map((field) => field.name),
      };
    };
    const before = await volunteers();
    const at = (path: string) => join(workspace.rootPath, path);
    const fileFields = async () =>
      (
        JSON.parse(await readFile(at(before.datasetPath), "utf8")) as DatasetDefinition
      ).tables[0]!.fields.map((field) => field.name);

    const definition = JSON.parse(
      await readFile(at(before.datasetPath), "utf8"),
    ) as DatasetDefinition;
    const schemaSql = await readFile(at(definition.schemaPath), "utf8");
    const operationSource = await readFile(at(definition.operationsPath), "utf8");
    const generated = generateDatasetSchemaChange({
      revision: describeDatasetRevision({
        definition,
        revision: before.revision,
        schemaSql,
        operationSource,
      }),
      schemaSql,
      operationSource,
      change: {
        kind: "addField",
        tableId: before.tables[0]!.tableId,
        field: { name: "Due date", type: "date", required: false, unique: false },
      },
    });
    for (const [path, source] of Object.entries(generated.files)) {
      const target = at(path === generated.descriptorPath ? before.datasetPath : path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);
    }
    const asked = await runDohcCli(workspace, [
      "dataset",
      "askToApply",
      JSON.stringify({
        workspaceId,
        datasetPath: before.datasetPath,
        migrationPath: generated.migrationPath,
      }),
      "--as-agent",
      "--json",
    ]);
    expect(asked.stderr).toBe("");
    const changeFile = asked.stdout.match(/[\w./-]*changes\/[0-9a-f-]{36}\.json/u)?.[0];
    if (!changeFile) throw Error(`askToApply wrote no change file: ${asked.stdout}`);
    await page.evaluate(async (id) => {
      await window.dohcDesktop!.createChatChannel({
        workspaceId: id,
        name: "Sign-ups",
        type: "chat",
      });
    }, workspaceId);
    const posted = await runDohcCli(workspace, [
      "chat",
      "post",
      "Sign-ups",
      "--attach",
      changeFile,
      "--needs-decision",
      "--as-agent",
      "I can add a Due date field to Volunteers. Apply it?",
    ]);
    expect(posted.stderr).toBe("");
    const threadId = posted.stdout.match(/^posted (\S+) /mu)?.[1];
    if (!threadId) throw Error(`chat post named no thread: ${posted.stdout}`);

    expect(await fileFields()).toContain("Due date");
    expect((await volunteers()).fields).not.toContain("Due date");

    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "Sign-ups" })
      .click();
    const card = page.getByTestId("chats-channel-view").getByTestId("chats-lane-change-card");
    await expect(card).toHaveAttribute("data-state", "waiting", { timeout: 30_000 });
    await expect(table).toHaveCount(1);
    await expect(table.getByRole("columnheader").filter({ hasText: "Name" })).toBeVisible();
    await expect(table.getByRole("columnheader").filter({ hasText: "Due date" })).toHaveCount(0);
    await card.getByTestId("chats-lane-change-apply").click();
    await expect(card).toHaveAttribute("data-state", "applied", { timeout: 30_000 });
    await expect(table.getByRole("columnheader").filter({ hasText: "Due date" })).toBeVisible({
      timeout: 30_000,
    });

    const after = await volunteers();
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.fields).toContain("Due date");
    expect(after.fields).toEqual(await fileFields());
    expect((await runDohcCli(workspace, ["chat", "show", threadId, "--peek"])).stdout).toContain(
      "Applied the change to Volunteers.",
    );

    // A chat shows in one group at a time, so its Split right moves it to a new group.
    const second = page.getByRole("region", { name: "Editor group 2", exact: true });
    await second.getByTestId("create-editor-group-right").click();
    const third = page.getByRole("region", { name: "Editor group 3", exact: true });
    await expect(third.getByTestId("chats-channel-view")).toBeVisible();
    await expect(page.getByTestId("chats-channel-view")).toHaveCount(1);
    await expect(second.getByRole("region", { name: "Volunteers", exact: true })).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@dataset-collection bound app drift appears in migration review and unpinned forms re-approve cleanly", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send("desktop:menu-command", "new-collection"),
    );
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Fundraiser");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const collection = page.getByRole("region", { name: "Fundraiser", exact: true });
    await expect(collection).toBeVisible();

    const listed = await page.evaluate(
      async (id) => window.dohcDesktop!.dataset({ workspaceId: id, action: "list" }),
      workspaceId,
    );
    if (listed.kind !== "list" || !listed.datasets[0]?.datasetPath)
      throw Error("Expected the new Collection.");
    const datasetPath = listed.datasets[0].datasetPath;
    const described = await page.evaluate(async (req) => window.dohcDesktop!.dataset(req), {
      workspaceId,
      action: "describe" as const,
      datasetPath,
    });
    if (described.kind !== "description") throw Error("Expected Collection description.");
    const table = described.dataset.tables[0]!;
    const createOp = described.dataset.operations.find((op) => op.kind === "create")!;

    const formCreated = await page.evaluate(async (req) => window.dohcDesktop!.dataset(req), {
      workspaceId,
      action: "createForm" as const,
      datasetPath,
      revision: described.dataset.revision,
      revisionSha256: described.dataset.revisionSha256,
      tableId: table.tableId,
      createOperationId: createOp.operationId,
      appRoot: "apps/signup",
      fieldIds: createOp.fieldIds,
    });
    expect(formCreated.kind).toBe("form-created");
    const manifestJson = JSON.parse(
      await readFile(join(workspace.rootPath, "apps", "signup", "app.publish.json"), "utf8"),
    );
    expect(manifestJson.dataset.revision).toBeUndefined();
    expect(manifestJson.dataset.revisionSha256).toBeUndefined();

    const cliApp = async (verb: string, request: Record<string, unknown>) => {
      const out = await runDohcCli(workspace, ["app", verb, JSON.stringify(request), "--json"]);
      expect(out.stderr).toBe("");
      return JSON.parse(out.stdout);
    };
    const prep1 = await cliApp("prepareLocal", { workspaceId, appRoot: "apps/signup" });
    expect(prep1.kind).toBe("prepared");
    const pub1 = await cliApp("approve", {
      workspaceId,
      approvalId: prep1.approvalId,
      candidateDigest: prep1.candidateDigest,
    });
    expect(pub1.kind).toBe("published");

    const writeTypes = async () => {
      const out = await runDohcCli(workspace, [
        "dataset",
        "types",
        JSON.stringify({ workspaceId, datasetPath }),
        "--json",
      ]);
      expect(out.stderr).toBe("");
      const result = JSON.parse(out.stdout);
      expect(result).toMatchObject({ kind: "types-written" });
      expect(result.path).toMatch(/^\.dohc\/types\/[a-z0-9-]+\.d\.ts$/);
      return { ...result, text: await readFile(join(workspace.rootPath, result.path), "utf8") };
    };
    const checked = await cliApp("checkLocal", { workspaceId, appRoot: "apps/signup" });
    const types1 = await writeTypes();
    expect(types1.revision).toBe(1);
    expect(types1.text).toContain("export interface Tables {");
    expect(types1.text).toContain(`  ${JSON.stringify(createOp.name)}: {\n    kind: "create";`);
    expect(types1.text).toContain(JSON.stringify(createOp.fieldIds[0]));
    expect(await cliApp("checkLocal", { workspaceId, appRoot: "apps/signup" })).toEqual(checked);

    await (await collectionCommand(collection, "Fields and names")).click();
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Name", { exact: true }).fill("Notes");
    await fields.getByRole("button", { name: "Review change", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Review Collection change" });
    const connected = review.getByRole("region", { name: "Connected apps" });
    await expect(connected).toBeVisible();
    await expect(connected).toContainText("Connected apps (1)");
    await expect(connected).toContainText("apps/signup");
    await expect(connected).toContainText("Local");
    await expect(connected).toContainText("Needs approval again");
    await page.screenshot({ path: test.info().outputPath("bound-app-migration-review.png") });
    await review
      .getByRole("checkbox", { name: "I reviewed this change and its effect on existing data" })
      .check();
    await review.getByRole("button", { name: "Approve change" }).click();
    await expect(review).toBeHidden();
    const types2 = await writeTypes();
    expect(types2).toMatchObject({ path: types1.path, revision: 2 });
    expect(types2.text).toContain("from revision 2 of");

    const cliPerms = async () => {
      const out = await runDohcCli(workspace, [
        "dataset",
        "permissions",
        JSON.stringify({ workspaceId, datasetPath }),
        "--json",
      ]);
      expect(out.stderr).toBe("");
      return JSON.parse(out.stdout);
    };
    const stalePerms = await cliPerms();
    expect(stalePerms.boundApps).toMatchObject([
      { scope: "local", appRoot: "apps/signup", status: "needs-refresh" },
    ]);

    const prep2 = await cliApp("prepareLocal", { workspaceId, appRoot: "apps/signup" });
    expect(prep2.kind).toBe("prepared");
    const pub2 = await cliApp("approve", {
      workspaceId,
      approvalId: prep2.approvalId,
      candidateDigest: prep2.candidateDigest,
    });
    expect(pub2.kind).toBe("published");

    const refreshedPerms = await cliPerms();
    expect(refreshedPerms.boundApps).toMatchObject([
      {
        scope: "local",
        publicationId: pub2.publicationId,
        appRoot: "apps/signup",
        pinnedRevision: 2,
        status: "compatible",
      },
    ]);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
