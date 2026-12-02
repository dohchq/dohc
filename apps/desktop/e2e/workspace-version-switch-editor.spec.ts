import { expect, test, type Page } from "@playwright/test";
import { DOCUMENT_END } from "./helpers/keys";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { activityPin } from "../src/testPins";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// The version-switch-while-open re-bind. switchVersion settles and closes
// every live engine Y.Doc session before materializing, and the open editor
// must re-bind too, or it keeps showing the old version's live doc.
// useEngineDoc keys on the active version
// (the shell's versionEpoch), so a switch flushes+reopens the session against
// the now-active version's Y.Doc lineage — resume-never-reseed for a replicated
// doc, reseed-from-the-freshly-materialized-file for a local-only doc. This
// spec opens a rich doc, edits it in a version, switches the active version
// while it stays open, and pins that the editor re-binds to the correct
// version's content with edits landing in the correct version (no stale doc,
// no two-lineage bleed).

const requireModule = createRequire(import.meta.url);
const { DatabaseSync } = requireModule("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): {
      get(...params: unknown[]): Record<string, unknown> | undefined;
    };
    close(): void;
  };
};

function withEngineDb<T>(
  rootPath: string,
  read: (db: InstanceType<typeof DatabaseSync>) => T,
): T | null {
  let db: InstanceType<typeof DatabaseSync>;
  try {
    db = new DatabaseSync(join(rootPath, ".dohc/engine/engine.db"), {
      readOnly: true,
    });
  } catch {
    return null;
  }
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function engineVersionIdByName(rootPath: string, name: string): string | null {
  return withEngineDb(rootPath, (db) => {
    const row = db.prepare("SELECT version_id FROM versions WHERE name = ?").get(name);
    return row ? String(row.version_id) : null;
  });
}

function engineSnapshotText(rootPath: string, versionId: string, path: string): string | null {
  return withEngineDb(rootPath, (db) => {
    const row = db
      .prepare(
        `SELECT b.text AS text
         FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256
         WHERE s.version_id = ? AND s.path = ?`,
      )
      .get(versionId, path);
    return row ? String(row.text) : null;
  });
}

async function editorText(page: Page): Promise<string> {
  return (await page.getByTestId("markdown-editor").innerText()).trim();
}

async function openVersionMenu(page: Page): Promise<void> {
  const button = page.getByTestId("version-menu-button");
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByTestId("version-menu")).toBeVisible();
}

async function expectActiveVersion(page: Page, name: string): Promise<void> {
  await expect(page.getByTestId("version-menu-active")).toHaveText(name, {
    timeout: 20_000,
  });
  await expect(page.getByTestId("version-menu-button")).toBeEnabled();
}

async function createVersionViaMenu(page: Page, name: string): Promise<void> {
  await openVersionMenu(page);
  await page.getByTestId("version-new").click();
  await page.getByTestId("version-new-input").fill(name);
  await page.getByTestId("version-new-input").press("Enter");
  await expectActiveVersion(page, name);
}

async function switchVersionViaMenu(page: Page, name: string): Promise<void> {
  await openVersionMenu(page);
  await page.locator(`[data-testid="version-item"][data-version-name="${name}"]`).click();
  await expectActiveVersion(page, name);
}

async function waitForEngineEditor(page: Page): Promise<void> {
  // The engine session going live removes the local-editor Edit toggle and shows
  // the WYSIWYG surface. Give it the async IPC slack the other engine specs use.
  await expect(page.getByTestId("markdown-edit-toggle")).toHaveCount(0, {
    timeout: 15_000,
  });
  await expect(page.getByTestId("markdown-editor")).toBeVisible();
}

test("switching the active version while a rich doc stays open re-binds the editor to the new version", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const mainSentinel = "MAINLINE-only-on-main";
  const draftSentinel = "DRAFTONLY-only-on-draft";

  try {
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: `# Plan\n\n${mainSentinel}\n` }]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await expectActiveVersion(page, "Main");
    await waitForWorkspaceFile(page, workspace.workspaceId, "plan.md");

    await explorerRow(page, "plan.md").click();
    await waitForEngineEditor(page);
    await expect.poll(() => editorText(page), { timeout: 15_000 }).toContain(mainSentinel);

    await createVersionViaMenu(page, "Draft");
    const draftId = engineVersionIdByName(temp.rootPath, "Draft");
    expect(draftId).not.toBeNull();
    await waitForEngineEditor(page);
    await expect.poll(() => editorText(page), { timeout: 15_000 }).toContain(mainSentinel);

    const editor = page.getByTestId("markdown-editor");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(` ${draftSentinel}`);
    await expect(page.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "saved", {
      timeout: 15_000,
    });
    await expect.poll(() => editorText(page), { timeout: 15_000 }).toContain(draftSentinel);

    await switchVersionViaMenu(page, "Main");
    await waitForEngineEditor(page);
    await expect.poll(() => editorText(page), { timeout: 20_000 }).toContain(mainSentinel);
    await expect
      .poll(() => editorText(page).then((text) => text.includes(draftSentinel)), {
        timeout: 20_000,
      })
      .toBe(false);
    await expect
      .poll(
        async () =>
          (await readFile(join(temp.rootPath, "plan.md"), "utf8")).includes(draftSentinel),
        {
          timeout: 20_000,
        },
      )
      .toBe(false);

    await switchVersionViaMenu(page, "Draft");
    await waitForEngineEditor(page);
    await expect.poll(() => editorText(page), { timeout: 20_000 }).toContain(draftSentinel);

    await expect
      .poll(() => engineSnapshotText(temp.rootPath, draftId ?? "", "plan.md"), {
        timeout: 30_000,
      })
      .toContain(draftSentinel);
    const mainSnapshot = engineSnapshotText(temp.rootPath, "main", "plan.md");
    expect(mainSnapshot ?? "").toContain(mainSentinel);
    expect(mainSnapshot ?? "").not.toContain(draftSentinel);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("WorkRef peek IPC reads refuse stale version content after a real version switch", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const mainSecret = "MAIN-PEEK-SECRET-ONLY";
  const draftBody = "DRAFT-PEEK-BODY-ONLY";

  try {
    await writeWorkspaceFiles(temp, [
      { path: "plan.md", contents: `# Plan\n\n${mainSecret}\n` },
      {
        path: "MiniApp/index.html",
        contents: "<!doctype html><title>Mini app</title><main>Hello</main>",
      },
      {
        path: "MiniApp/app.publish.json",
        contents: JSON.stringify({
          entryPath: "index.html",
          dataset: {
            kind: "dataset",
            datasetPath: "MainLog/dataset.json",
            operations: ["list"],
          },
        }),
      },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await expectActiveVersion(page, "Main");
    await waitForWorkspaceFile(page, workspaceId, "plan.md");
    await waitForWorkspaceFile(page, workspaceId, "MiniApp/index.html");
    await trustOpenWorkspace(desktop);
    await waitForCliEndpoint(temp.homeDir);

    const cli = async (...args: string[]) =>
      JSON.parse((await runDohcCli(temp, [...args, "--as-agent", "--json"])).stdout);
    await cli("chat", "create-group", "Notes", "--type", "posts");
    const fileLink = await cli("chat", "link", "--path", "plan.md");
    const appLink = await cli("chat", "link", "--path", "MiniApp");
    await cli(
      "chat",
      "post",
      "Notes",
      "--agent",
      "Nova",
      "--title",
      "Version check",
      `Inspect ${fileLink.link} and ${appLink.link}.`,
    );

    const refOf = (link: string) => {
      const match = /@\[work:([^\]]+)\]/u.exec(link);
      if (!match?.[1]) throw Error(`Unexpected work link: ${link}`);
      return match[1];
    };
    const fileRef = refOf(fileLink.link);
    const appRef = refOf(appLink.link);

    const mainViews = await page.evaluate(
      async ({ id, refs }) =>
        window.dohcDesktop!.describeWorkReferences({ workspaceId: id, references: refs }),
      { id: workspaceId, refs: [fileRef, appRef] },
    );
    const mainFileView = mainViews.find((v) => v.reference === fileRef);
    const mainAppView = mainViews.find((v) => v.reference === appRef);
    expect(mainFileView?.versionId).toBeTruthy();
    expect(mainAppView?.versionId).toBe(mainFileView?.versionId);
    const mainVersionId = mainFileView!.versionId!;

    // Verify live chat peek renders Main's content before switching.
    await page.getByTestId(activityPin("chats")).click();
    await page.getByTestId("chats-channel").filter({ hasText: "Notes" }).click();
    const card = page.locator("main").getByTestId("chats-post-card").filter({
      hasText: "Version check",
    });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.click();
    const thread = page.locator("main").getByTestId("chats-thread-view");
    const fileChip = thread
      .getByTestId("chats-message-body")
      .getByRole("button", { name: "Open plan.md", exact: true });
    await expect(fileChip).toBeVisible({ timeout: 20_000 });
    await fileChip.hover();
    const peek = page.getByTestId("work-ref-peek-card");
    await expect(peek).toBeVisible({ timeout: 10_000 });
    await expect(peek).toContainText(mainSecret);
    await page.keyboard.press("Escape");
    await expect(peek).toBeHidden();

    // Switch to Draft and diverge both plan.md and MiniApp/app.publish.json.
    await createVersionViaMenu(page, "Draft");
    const draftId = engineVersionIdByName(temp.rootPath, "Draft");
    expect(draftId).toBeTruthy();
    expect(draftId).not.toBe(mainVersionId);
    await mkdir(join(temp.rootPath, "MiniApp"), { recursive: true });
    await writeFile(join(temp.rootPath, "plan.md"), `# Plan\n\n${draftBody}\n`);
    await writeFile(
      join(temp.rootPath, "MiniApp", "app.publish.json"),
      JSON.stringify({
        entryPath: "index.html",
        dataset: {
          kind: "dataset",
          datasetPath: "DraftLog/dataset.json",
          operations: ["list"],
        },
      }),
    );

    // Real main.ts IPC handlers MUST refuse stale Main expectedVersionId reads while Draft is active.
    const staleFileRead = await page.evaluate(
      async ({ id, expectedVersionId }) => {
        try {
          const result = await window.dohcDesktop!.readWorkspaceText({
            workspaceId: id,
            relativePath: "plan.md",
            expectedVersionId,
          });
          return { ok: true as const, text: result.text };
        } catch (error) {
          return {
            ok: false as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      },
      { id: workspaceId, expectedVersionId: mainVersionId },
    );
    expect(staleFileRead.ok).toBe(false);
    if (!staleFileRead.ok) expect(staleFileRead.message).toMatch(/version changed/i);

    const staleAppRead = await page.evaluate(
      async ({ id, expectedVersionId }) =>
        window.dohcDesktop!.getSitePackage({
          workspaceId: id,
          path: "MiniApp",
          includeDeclaredCollections: true,
          expectedVersionId,
        }),
      { id: workspaceId, expectedVersionId: mainVersionId },
    );
    expect(staleAppRead).toBeNull();

    // Matching Draft expectedVersionId reads succeed and reflect Draft's diverged content.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ id, expectedVersionId }) => {
              const [file, site] = await Promise.all([
                window.dohcDesktop!.readWorkspaceText({
                  workspaceId: id,
                  relativePath: "plan.md",
                  expectedVersionId,
                }),
                window.dohcDesktop!.getSitePackage({
                  workspaceId: id,
                  path: "MiniApp",
                  includeDeclaredCollections: true,
                  expectedVersionId,
                }),
              ]);
              return {
                text: file.text,
                datasets: site?.declaredCollections?.datasetPaths ?? [],
              };
            },
            { id: workspaceId, expectedVersionId: draftId! },
          ),
        { timeout: 20_000 },
      )
      .toMatchObject({
        text: expect.stringContaining(draftBody),
        datasets: ["DraftLog/dataset.json"],
      });

    // Main-scoped WorkRefs resolve as unavailable on Draft through real describeWorkReferences.
    const draftViews = await page.evaluate(
      async ({ id, refs }) =>
        window.dohcDesktop!.describeWorkReferences({ workspaceId: id, references: refs }),
      { id: workspaceId, refs: [fileRef, appRef] },
    );
    expect(draftViews.every((v) => v.kind === null && v.open === null)).toBe(true);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
