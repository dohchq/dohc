import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// THE WEDGE DEMO AS A TEST. A user creates a named version, edits
// in it, switches between versions (disk content swaps), compares, and merges
// back into Main — all through the product UI, zero git vocabulary. Engine
// assertions read the persisted engine.db directly (WAL mode makes a
// read-only cross-process connection safe while the app holds the database).

const requireModule = createRequire(import.meta.url);
const { DatabaseSync } = requireModule("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>;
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
    // engine.db may not exist yet while the app is still opening.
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

function engineSnapshotBytes(rootPath: string, versionId: string, path: string): Buffer | null {
  return withEngineDb(rootPath, (db) => {
    const row = db
      .prepare(
        // A binary head keeps its content address in binary_sha256, and
        // blob_sha256 is NULL for it, so the join has to use that column. The
        // previous query also selected `bb.content`, which binary_blobs does
        // not have: every call threw, so this spec was red, not weak.
        `SELECT bb.bytes AS bytes
         FROM snapshots s JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256
         WHERE s.version_id = ? AND s.path = ?`,
      )
      .get(versionId, path);
    return row ? Buffer.from(row.bytes as Uint8Array) : null;
  });
}

async function readWorkspaceText(rootPath: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(rootPath, path), "utf8");
  } catch {
    return null;
  }
}

async function readWorkspaceBytes(rootPath: string, path: string): Promise<Buffer | null> {
  try {
    return await readFile(join(rootPath, path));
  } catch {
    return null;
  }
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

test("the wedge: create a version, edit in it, switch, and merge back to Main", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "v1 text\n" }]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);

    await expectActiveVersion(page, "Main");

    await createVersionViaMenu(page, "Draft");
    const draftId = engineVersionIdByName(temp.rootPath, "Draft");
    expect(draftId).not.toBeNull();

    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "draft text\n" }]);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, draftId ?? "", "plan.md"), { timeout: 30_000 })
      .toBe("draft text\n");
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("v1 text\n");

    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("v1 text\n");

    await switchVersionViaMenu(page, "Draft");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("draft text\n");

    await openVersionMenu(page);
    await page.getByTestId("version-compare").click();
    await expect(page.getByTestId("version-compare-page")).toBeVisible();
    await expect(
      page.locator('[data-testid="version-compare-file"][data-compare-path="plan.md"]'),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("version-compare-scope")).toContainText("Agent link");
    await expect(page.getByTestId("version-compare-back-to-main")).toBeVisible();

    await page.getByTestId("version-compare-keep-in-main").click();
    await expect(page.getByTestId("version-merge-dialog")).toBeVisible();
    await page.getByTestId("version-merge-confirm").click();
    await expect(page.getByTestId("version-merge-status")).toHaveText(/Merged 1 file into Main/, {
      timeout: 30_000,
    });
    await page.getByTestId("version-merge-done").click();
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("draft text\n");

    await expect(page.getByTestId("version-compare-empty")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("version-compare-keep-in-main")).toHaveCount(0);
    await page.getByTestId("version-compare-back-to-main").click();
    await expectActiveVersion(page, "Main");
    await expect(page.getByTestId("version-compare-page")).toBeVisible();
    await expect(page.getByTestId("version-compare-back-to-main")).toHaveCount(0);
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("draft text\n");

    // An agent changes versions through the CLI, and the open window follows.
    await waitForCliEndpoint(temp.homeDir);
    const agent = async (...args: string[]) =>
      JSON.parse((await runDohcCli(temp, ["version", ...args, "--json"])).stdout) as unknown;
    expect(await agent("create", "Agent draft")).toMatchObject({
      version: { name: "Agent draft" },
    });
    await expectActiveVersion(page, "Agent draft");
    expect(await agent("switch", "Main")).toMatchObject({ version: { name: "Main" } });
    await expectActiveVersion(page, "Main");
    expect(await agent("archive", "Agent draft")).toMatchObject({ archived: true });
    // An open version menu keeps its list until its own next change, so read
    // the list as the agent does.
    const listed = (await agent("list")) as { versions: { name: string }[] };
    expect(listed.versions.map((version) => version.name)).not.toContain("Agent draft");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("conflicting edits surface a calm conflict panel and keep-this-side resolves it", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "base line\n" }]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await expectActiveVersion(page, "Main");

    // Make sure the base content is captured into Main before forking so the
    // fork point (and later three-way merge base) is "base line".
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "notes.md"), {
        timeout: 30_000,
      })
      .toBe("base line\n");

    await createVersionViaMenu(page, "Feature");
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "feature side\n" }]);
    const featureId = engineVersionIdByName(temp.rootPath, "Feature");
    expect(featureId).not.toBeNull();
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, featureId ?? "", "notes.md"), {
        timeout: 30_000,
      })
      .toBe("feature side\n");

    await switchVersionViaMenu(page, "Main");
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "main side\n" }]);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "notes.md"), {
        timeout: 30_000,
      })
      .toBe("main side\n");

    await switchVersionViaMenu(page, "Feature");
    await openVersionMenu(page);
    await page.getByTestId("version-merge").click();
    await page.getByTestId("version-merge-confirm").click();
    const conflict = page.locator(
      '[data-testid="version-conflict"][data-conflict-path="notes.md"]',
    );
    await expect(conflict).toBeVisible({ timeout: 30_000 });
    await expect(conflict).toContainText("main side");
    await expect(conflict).toContainText("feature side");
    const dialogText = await page.getByTestId("version-merge-dialog").textContent();
    expect(dialogText ?? "").not.toContain("<<<<<<<");

    await conflict.getByTestId("version-conflict-keep-incoming").click();
    await expect(page.getByTestId("version-merge-status")).toHaveText(/^Merged .+ into Main$/, {
      timeout: 30_000,
    });
    await page.getByTestId("version-merge-done").click();

    expect(engineSnapshotText(temp.rootPath, "main", "notes.md")).toBe("feature side\n");
    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "notes.md"), { timeout: 20_000 })
      .toBe("feature side\n");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("binary assets switch byte-exactly and binary conflicts resolve by side", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    const mainBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const draftBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x02]);
    const mainConflictBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa]);
    const draftConflictBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xbb]);
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: mainBytes }]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await expectActiveVersion(page, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 30_000 })
      .toEqual(mainBytes);

    await createVersionViaMenu(page, "Binary Draft");
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: draftBytes }]);
    const draftId = engineVersionIdByName(temp.rootPath, "Binary Draft");
    expect(draftId).not.toBeNull();

    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(mainBytes);
    await switchVersionViaMenu(page, "Binary Draft");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftBytes);

    // Diverge the two sides. Each edit must be waited out twice over: a switch
    // materializes the version being entered, so an edit racing it is lost
    // under the bytes the switch is mirroring, and the merge reads HEADS, so an
    // edit the watcher has not captured yet merges the previous bytes.
    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(mainBytes);
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: mainConflictBytes }]);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, "main", "logo.png"), { timeout: 30_000 })
      .toEqual(mainConflictBytes);
    await switchVersionViaMenu(page, "Binary Draft");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftBytes);
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: draftConflictBytes }]);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, draftId ?? "", "logo.png"), {
        timeout: 30_000,
      })
      .toEqual(draftConflictBytes);

    await openVersionMenu(page);
    await page.getByTestId("version-merge").click();
    await page.getByTestId("version-merge-confirm").click();
    const conflict = page.locator(
      '[data-testid="version-conflict"][data-conflict-path="logo.png"]',
    );
    await expect(conflict.getByTestId("version-conflict-binary")).toBeVisible({
      timeout: 30_000,
    });
    await expect(conflict.getByTestId("version-conflict-combine")).toHaveCount(0);
    await conflict.getByTestId("version-conflict-keep-incoming").click();
    await expect(page.getByTestId("version-merge-status")).toHaveText(/^Merged .+ into Main$/, {
      timeout: 30_000,
    });
    await page.getByTestId("version-merge-done").click();
    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftConflictBytes);

    const mainKeepBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xcc, 0x01]);
    const draftKeepBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd, 0x02]);
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: mainKeepBytes }]);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, "main", "logo.png"), { timeout: 30_000 })
      .toEqual(mainKeepBytes);
    await switchVersionViaMenu(page, "Binary Draft");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftConflictBytes);
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: draftKeepBytes }]);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, draftId ?? "", "logo.png"), {
        timeout: 30_000,
      })
      .toEqual(draftKeepBytes);

    await openVersionMenu(page);
    await page.getByTestId("version-merge").click();
    await page.getByTestId("version-merge-confirm").click();
    const keepMineConflict = page.locator(
      '[data-testid="version-conflict"][data-conflict-path="logo.png"]',
    );
    await expect(keepMineConflict.getByTestId("version-conflict-binary")).toBeVisible({
      timeout: 30_000,
    });
    await keepMineConflict.getByTestId("version-conflict-keep-current").click();
    await expect(page.getByTestId("version-merge-status")).toHaveText(/^Merged .+ into Main$/, {
      timeout: 30_000,
    });
    await page.getByTestId("version-merge-done").click();

    expect(engineSnapshotBytes(temp.rootPath, "main", "logo.png")).toEqual(mainKeepBytes);
    await switchVersionViaMenu(page, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(mainKeepBytes);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// A known defect. A merge leaves the merge base where the version started,
// so a second merge of lines the version changed again asks which copy to
// keep, though both copies are the person's own. The test expects the clean
// result, and is marked as failing only once the second merge answers, so a
// failure before that still fails the run. When the fix lands it passes, and
// Playwright reports that until the mark goes.
test("a version merges cleanly a second time after it changes the same lines again", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "first\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await expectActiveVersion(page, "Main");
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "plan.md"), { timeout: 30_000 })
      .toBe("first\n");
    await createVersionViaMenu(page, "Draft");
    const draftId = engineVersionIdByName(temp.rootPath, "Draft");
    if (draftId === null) throw new Error("the engine has no version named Draft");

    const editAndMerge = async (contents: string) => {
      await writeWorkspaceFiles(temp, [{ path: "plan.md", contents }]);
      await expect
        .poll(() => engineSnapshotText(temp.rootPath, draftId, "plan.md"), { timeout: 30_000 })
        .toBe(contents);
      await openVersionMenu(page);
      await page.getByTestId("version-merge").click();
      await page.getByTestId("version-merge-confirm").click();
      await expect(page.getByTestId("version-merge-status")).toBeVisible({ timeout: 30_000 });
    };

    await editAndMerge("second\n");
    await expect(page.getByTestId("version-merge-status")).toHaveText(/^Merged 1 file into Main$/);
    await page.getByTestId("version-merge-done").click();
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("second\n");

    await editAndMerge("third\n");
    test.fail(true, "Known M4 (#3211): the second merge asks which copy to keep");
    await expect(page.getByTestId("version-conflict")).toHaveCount(0, { timeout: 5_000 });
    await expect(page.getByTestId("version-merge-status")).toHaveText(/^Merged 1 file into Main$/, {
      timeout: 5_000,
    });
    await page.getByTestId("version-merge-done").click();
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("third\n");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
