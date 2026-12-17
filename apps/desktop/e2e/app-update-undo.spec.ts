import { expect, test, type Browser, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION, type CliActor } from "@dohc/cli/protocol";
import type { OwnerAppPublicationRequest } from "@dohc/cli/app-publication";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { collectionCommand } from "./helpers/dataCollection";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerAppRow,
  openExplorerView,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
} from "./helpers/workspace";

const appRoot = "personal-control-tower";
const datasetPath = `${appRoot}/expenses/dataset.json`;
const migrationPath = `${appRoot}/expenses/002-label.sql`;

test("@app-backend-local undoes an app update that migrated its Collection, from the desktop and the CLI", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const context = await browser.newContext();
  const shotDir = process.env.DOHC_PROOF_SCREENSHOT_DIR;
  try {
    await cp(resolve(desktopRoot, "../../examples", appRoot), join(workspace.rootPath, appRoot), {
      recursive: true,
    });
    if (shotDir) await mkdir(shotDir, { recursive: true });
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    for (const path of [`${appRoot}/app.publish.json`, `${appRoot}/index.tsx`, datasetPath])
      await waitForWorkspaceFile(page, workspaceId, path);
    const cli = (verb: "appPublication" | "dataset", request: object, actor: CliActor = "human") =>
      sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb,
          args: { cwd: workspace.rootPath, actor, request },
        } as Parameters<typeof sendCliRequest>[0],
        { stateDir: workspace.homeDir },
      ) as Promise<Record<string, unknown>>;
    const stageAndApprove = async (migrations?: Record<string, string>) => {
      const staged = await cli(
        "appPublication",
        { action: "stage", workspaceId, appRoot, ...(migrations ? { migrations } : {}) },
        "agent",
      );
      expect(staged.kind).toBe("staged");
      await openExplorerView(page);
      await explorerAppRow(page, appRoot).click();
      await page.getByTestId("app-view-review").click();
      const dialog = page.getByTestId("app-publication-dialog");
      await dialog.getByTestId("staged-app-approve").click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
    };
    const appText = async () => activeAppText(browser, page, workspaceId);

    // Version 1, with one saved expense.
    await stageAndApprove();
    const launched = await publish(page, {
      action: "launchLocal",
      workspaceId,
      ...(await active(page, workspaceId)),
    });
    if (launched.kind !== "localLaunched") throw new Error("Expected a local launch.");
    const appPage = await context.newPage();
    await appPage.goto(launched.url);
    const app = appPage.frameLocator("iframe");
    await app.getByRole("button", { name: "Add expense", exact: true }).first().click();
    await app.getByLabel("Merchant").fill("Blue Bottle");
    await app.getByLabel("Amount").fill("6.50");
    await app.getByRole("button", { name: "Save expense", exact: true }).click();
    await expect(app.getByText("Blue Bottle")).toBeVisible({ timeout: 15_000 });
    await appPage.close();

    // Version 2 adds a field, and its migration rewrites every merchant in capitals.
    const update = async () => {
      const schemaFile = join(workspace.rootPath, appRoot, "expenses/schema.sql");
      const schema = await readFile(schemaFile, "utf8");
      // SQLite stores an added column as ", label TEXT" before the closing parenthesis.
      if (!schema.includes("label TEXT"))
        await writeFile(schemaFile, schema.replace("note TEXT\n)", "note TEXT\n, label TEXT)"));
      const descriptorFile = join(workspace.rootPath, datasetPath);
      const descriptor = JSON.parse(await readFile(descriptorFile, "utf8"));
      const fields = descriptor.tables[0].fields as Array<{ sqlColumn: string }>;
      if (!fields.some((field) => field.sqlColumn === "label"))
        fields.push({ name: "Label", sqlColumn: "label", type: "text" } as never);
      await writeFile(descriptorFile, JSON.stringify(descriptor, null, 2));
      const indexFile = join(workspace.rootPath, appRoot, "index.tsx");
      const index = await readFile(indexFile, "utf8");
      await writeFile(indexFile, index.replace('title="Control Tower"', 'title="Control Tower 2"'));
      await writeFile(
        join(workspace.rootPath, migrationPath),
        "ALTER TABLE expenses ADD COLUMN label TEXT;\nUPDATE expenses SET merchant = upper(merchant);\n",
      );
      await waitForWorkspaceFile(page, workspaceId, migrationPath);
      await stageAndApprove({ expenses: migrationPath });
      await expect.poll(appText, { timeout: 20_000 }).toContain("BLUE BOTTLE");
      expect(await appText()).toContain("Control Tower 2");
    };
    await update();

    // Undo from the desktop: History, then the earlier app version.
    await openExplorerView(page);
    const tray = page.getByTestId("sidebar-app-collections-toggle").first();
    if ((await tray.getAttribute("aria-expanded")) !== "true") await tray.click();
    await page
      .locator(`[data-testid="collection-row"][data-dataset-path="${datasetPath}"]`)
      .first()
      .click();
    const collection = page.getByRole("region", { name: "Expenses", exact: true });
    await (await collectionCommand(collection, "History")).click();
    const history = page.getByTestId("collection-history-panel");
    const change = history
      .locator("details")
      .filter({ has: page.locator("summary", { hasText: "Fields and rules" }) })
      .first();
    await change.locator("summary").first().click();
    await change.getByRole("button", { name: "Compare change", exact: true }).click();
    await history.getByRole("button", { name: "Review reversal", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Undo Collection change", exact: true });
    await expect(review.getByTestId("migration-undo-summary")).toContainText(
      "Records go back to how they were just before this change.",
    );
    if (shotDir)
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await review.screenshot({
          animations: "disabled",
          path: join(shotDir, `undo-review-${theme}.png`),
        });
      }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
    await expect(
      review.getByRole("checkbox", {
        name: "I reviewed this change and its effect on existing data",
      }),
    ).toHaveCount(0);
    await review.getByRole("button", { name: "Undo change", exact: true }).click();
    await expect(review).toBeHidden({ timeout: 30_000 });
    await restoreEarlierVersion(page);
    await expect.poll(appText, { timeout: 20_000 }).toContain("Blue Bottle");
    expect(await appText()).not.toContain("Control Tower 2");
    if (shotDir) await page.screenshot({ path: join(shotDir, "after-undo-desktop.png") });

    // Apply the same update again, then undo it through the CLI.
    await update();
    const described = (await cli("dataset", { action: "describe", workspaceId, datasetPath })) as {
      dataset: { revision: number; revisionSha256: string };
    };
    const page1 = (await cli("dataset", {
      action: "history",
      workspaceId,
      datasetPath,
      limit: 5,
    })) as {
      entries: Array<{ schema?: { previousRevisionHash: string; revisionHash: string } }>;
    };
    const latest = page1.entries.find((entry) => entry.schema)!.schema!;
    const undo = await cli("dataset", {
      action: "prepareHistoryRestore",
      workspaceId,
      datasetPath,
      revision: described.dataset.revision,
      revisionSha256: described.dataset.revisionSha256,
      targetRevisionSha256: latest.previousRevisionHash,
      changedRevisionSha256: latest.revisionHash,
    });
    expect(undo).toMatchObject({ kind: "migration-prepared", candidate: { restore: {} } });
    const prepared = undo as {
      preparationId: string;
      revision: { revisionSha256: string };
      approvalDigest: string;
    };
    expect(
      await cli("dataset", {
        action: "approveMigration",
        workspaceId,
        preparationId: prepared.preparationId,
        revisionSha256: prepared.revision.revisionSha256,
        approvalDigest: prepared.approvalDigest,
      }),
    ).toMatchObject({ kind: "migrated" });
    const listed = await cli("appPublication", { action: "listLocal", workspaceId, appRoot });
    const earlier = (listed as { history: Array<{ publicationId: string }> }).history[0]!;
    const reactivation = (await cli("appPublication", {
      action: "reviewReactivation",
      workspaceId,
      publicationId: earlier.publicationId,
    })) as { kind: string; approvalId: string; candidateDigest: string };
    expect(reactivation.kind).toBe("prepared");
    expect(
      await cli("appPublication", {
        action: "approve",
        workspaceId,
        approvalId: reactivation.approvalId,
        candidateDigest: reactivation.candidateDigest,
      }),
    ).toMatchObject({ kind: "published" });
    await expect.poll(appText, { timeout: 20_000 }).toContain("Blue Bottle");
    expect(await appText()).not.toContain("Control Tower 2");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await context.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

const publish = (page: Page, request: OwnerAppPublicationRequest) =>
  page.evaluate((input) => window.dohcDesktop!.publishOwnerApp(input), request);

async function active(page: Page, workspaceId: string) {
  const listed = await publish(page, { action: "listLocal", workspaceId, appRoot });
  if (listed.kind !== "localListed") throw new Error("Expected local publications.");
  const current = listed.publications.find((publication) => publication.active);
  if (!current) throw new Error("Expected an active publication.");
  return { publicationId: current.publicationId };
}

/** The text the app's active version shows, read from a fresh loopback launch. */
async function activeAppText(browser: Browser, page: Page, workspaceId: string) {
  const launched = await publish(page, {
    action: "launchLocal",
    workspaceId,
    ...(await active(page, workspaceId)),
  });
  if (launched.kind !== "localLaunched") return "";
  const context = await browser.newContext();
  try {
    const appPage = await context.newPage();
    await appPage.goto(launched.url);
    const body = appPage.frameLocator("iframe").locator("body");
    await body.getByText("Control Tower", { exact: false }).first().waitFor({ timeout: 15_000 });
    await body
      .getByText(/blue bottle/i)
      .first()
      .waitFor({ timeout: 15_000 })
      .catch(() => {});
    return await body.innerText();
  } catch {
    return "";
  } finally {
    await context.close();
  }
}

async function restoreEarlierVersion(page: Page) {
  await openExplorerView(page);
  await explorerAppRow(page, appRoot).click();
  await page.getByTestId("app-view-review").click();
  const dialog = page.getByTestId("app-publication-dialog");
  await dialog
    .getByTestId("app-earlier-versions")
    .getByRole("button", { name: "Review" })
    .first()
    .click();
  await expect(dialog.getByTestId("app-publication-approve")).toHaveText("Restore version");
  await dialog.getByTestId("app-publication-approve").click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}
