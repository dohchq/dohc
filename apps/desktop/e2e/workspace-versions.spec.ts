import { expect, test } from "@playwright/test";
import { readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { DOCUMENT_END } from "./helpers/keys";
import {
  cleanupDesktopWorkspace,
  closeHomeFile,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

// THE WEDGE DEMO AS A TEST. A person, through their agent, creates a named
// version, edits in it, switches between versions (disk content swaps),
// compares, and merges back into Main. On the canvas desktop the agent does
// this with `dohc version`, which the open app answers. Engine assertions read
// the persisted engine.db directly (WAL mode makes a read-only cross-process
// connection safe while the app holds the database).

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

type Version = { id: string; name: string };
type Conflict = {
  conflictId: string;
  path: string;
  contentKind: "text" | "binary";
  currentText: string | null;
  incomingText: string | null;
};
type Merged = {
  ok: true;
  version: Version;
  mergedFileCount: number;
  conflictCount: number;
  conflicts: Conflict[];
};

// `dohc version <args> --json`, as an agent runs it beside the open app.
async function version<T>(temp: TempWorkspace, ...args: string[]): Promise<T> {
  const { stdout } = await runDohcCli(temp, ["version", ...args, "--json"]);
  const result = JSON.parse(stdout) as T & { ok?: boolean };
  expect(result, `dohc version ${args.join(" ")}`).toMatchObject({ ok: true });
  return result;
}

async function activeVersion(temp: TempWorkspace): Promise<string | undefined> {
  const listed = await version<{ versions: Version[]; activeVersionId: string }>(temp, "list");
  return listed.versions.find((entry) => entry.id === listed.activeVersionId)?.name;
}

async function createVersion(temp: TempWorkspace, name: string): Promise<string> {
  const created = await version<{ version: Version }>(temp, "create", name);
  expect(created.version.name).toBe(name);
  return created.version.id;
}

async function switchVersion(temp: TempWorkspace, name: string): Promise<void> {
  const switched = await version<{ version: Version }>(temp, "switch", name);
  expect(switched.version.name).toBe(name);
}

async function merge(temp: TempWorkspace, name: string): Promise<Merged> {
  return version<Merged>(temp, "merge", name);
}

async function openDesktop(temp: TempWorkspace) {
  const desktop = await launchDesktopApp({ workspace: temp });
  try {
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await waitForCliEndpoint(temp.homeDir);
  } catch (error) {
    // The caller never gets this handle, so its cleanup cannot close the app.
    await desktop.close().catch(() => undefined);
    throw error;
  }
  return desktop;
}

test("the wedge: create a version, edit in it, switch, and merge back to Main", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "v1 text\n" }]);
    desktop = await openDesktop(temp);
    expect(await activeVersion(temp)).toBe("Main");

    const draftId = await createVersion(temp, "Draft");
    expect(await activeVersion(temp)).toBe("Draft");
    expect(engineVersionIdByName(temp.rootPath, "Draft")).toBe(draftId);

    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "draft text\n" }]);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, draftId, "plan.md"), { timeout: 30_000 })
      .toBe("draft text\n");
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("v1 text\n");

    await switchVersion(temp, "Main");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("v1 text\n");

    await switchVersion(temp, "Draft");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("draft text\n");

    // Compare names the changed file with both sides' text.
    const compared = await version<{ files: unknown[] }>(temp, "compare", "Draft");
    expect(compared.files).toEqual([
      expect.objectContaining({
        path: "plan.md",
        status: "modified",
        currentText: "v1 text\n",
        incomingText: "draft text\n",
      }),
    ]);

    const merged = await merge(temp, "Draft");
    expect(merged).toMatchObject({ mergedFileCount: 1, conflictCount: 0, conflicts: [] });
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("draft text\n");
    expect((await version<{ files: unknown[] }>(temp, "compare", "Draft")).files).toEqual([]);

    await switchVersion(temp, "Main");
    expect(await activeVersion(temp)).toBe("Main");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "plan.md"), { timeout: 20_000 })
      .toBe("draft text\n");

    // An archived version leaves the list.
    await createVersion(temp, "Agent draft");
    await switchVersion(temp, "Main");
    expect(await version(temp, "archive", "Agent draft")).toMatchObject({ archived: true });
    const listed = await version<{ versions: Version[] }>(temp, "list");
    expect(listed.versions.map((entry) => entry.name)).not.toContain("Agent draft");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent's switch goes on over a page deleted with unsaved text, and says where the text is", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "plan.md";

  try {
    await writeWorkspaceFiles(temp, [{ path, contents: "Main plan\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await waitForCliEndpoint(temp.homeDir);
    await waitForWorkspaceFile(page, workspaceId, path);
    const draftId = await createVersion(temp, "Draft");
    await openHomeFile(page, path);
    const editor = page.getByTestId("markdown-editor");
    await expect(editor).toContainText("Main plan");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.insertText(" first");
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, draftId, path), { timeout: 30_000 })
      .toBe("Main plan first\n");

    // The file goes before the next edit can save.
    await page.keyboard.insertText(" kept");
    await rm(join(temp.rootPath, path));
    await expect(page.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "error");

    const switched = await version<{ keptPages?: string[] }>(temp, "switch", "Main");
    expect(switched.keptPages).toEqual([path]);
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, path), { timeout: 20_000 })
      .toBe("Main plan\n");
    const words = `“${path}” was deleted or replaced outside dohc. Its last edits are kept in Notices.`;
    await expect(page.getByText(words).first()).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("kept-toast.png") });

    await closeHomeFile(page);
    await page.getByTestId("notice-center-toggle").click();
    const kept = page.getByTestId("notice-set-aside-edits");
    await expect(kept).toContainText("1 set-aside edit is waiting");
    await expect(kept).toContainText(path);
    await expect(page.getByText(`Could not save ${path}`)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("kept-notices.png") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("conflicting edits surface a calm conflict and keep-this-side resolves it", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "base line\n" }]);
    desktop = await openDesktop(temp);

    // Make sure the base content is captured into Main before forking so the
    // fork point (and later three-way merge base) is "base line".
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "notes.md"), {
        timeout: 30_000,
      })
      .toBe("base line\n");

    const featureId = await createVersion(temp, "Feature");
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "feature side\n" }]);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, featureId, "notes.md"), {
        timeout: 30_000,
      })
      .toBe("feature side\n");

    await switchVersion(temp, "Main");
    await expect
      .poll(() => readWorkspaceText(temp.rootPath, "notes.md"), { timeout: 20_000 })
      .toBe("base line\n");
    await writeWorkspaceFiles(temp, [{ path: "notes.md", contents: "main side\n" }]);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "notes.md"), {
        timeout: 30_000,
      })
      .toBe("main side\n");

    await switchVersion(temp, "Feature");
    const merged = await merge(temp, "Feature");
    expect(merged.conflictCount).toBe(1);
    // Each side is that side's own text, with no conflict markers.
    expect(merged.conflicts).toEqual([
      expect.objectContaining({
        path: "notes.md",
        contentKind: "text",
        currentText: "main side\n",
        incomingText: "feature side\n",
      }),
    ]);

    const [conflict] = merged.conflicts;
    const resolved = await version<{ conflicts: Conflict[] }>(
      temp,
      "resolve",
      conflict!.conflictId,
      "--keep",
      "incoming",
    );
    expect(resolved.conflicts).toEqual([]);
    expect(engineSnapshotText(temp.rootPath, "main", "notes.md")).toBe("feature side\n");
    await switchVersion(temp, "Main");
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

    desktop = await openDesktop(temp);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, "main", "logo.png"), { timeout: 30_000 })
      .toEqual(mainBytes);

    const draftId = await createVersion(temp, "Binary Draft");
    await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: draftBytes }]);
    await expect
      .poll(() => engineSnapshotBytes(temp.rootPath, draftId, "logo.png"), { timeout: 30_000 })
      .toEqual(draftBytes);

    await switchVersion(temp, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(mainBytes);
    await switchVersion(temp, "Binary Draft");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftBytes);

    // Diverge the two sides. Each edit must be waited out twice over: a switch
    // materializes the version being entered, so an edit racing it is lost
    // under the bytes the switch is mirroring, and the merge reads HEADS, so an
    // edit the watcher has not captured yet merges the previous bytes.
    const diverge = async (
      sides: Record<"mainBefore" | "mainSide" | "draftBefore" | "draftSide", Buffer>,
    ) => {
      const { mainBefore, mainSide, draftBefore, draftSide } = sides;
      await switchVersion(temp, "Main");
      await expect
        .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
        .toEqual(mainBefore);
      await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: mainSide }]);
      await expect
        .poll(() => engineSnapshotBytes(temp.rootPath, "main", "logo.png"), { timeout: 30_000 })
        .toEqual(mainSide);
      await switchVersion(temp, "Binary Draft");
      await expect
        .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
        .toEqual(draftBefore);
      await writeWorkspaceFiles(temp, [{ path: "logo.png", contents: draftSide }]);
      await expect
        .poll(() => engineSnapshotBytes(temp.rootPath, draftId, "logo.png"), {
          timeout: 30_000,
        })
        .toEqual(draftSide);
    };
    const binaryConflict = async (): Promise<Conflict> => {
      const merged = await merge(temp, "Binary Draft");
      expect(merged.conflicts).toEqual([
        expect.objectContaining({ path: "logo.png", contentKind: "binary" }),
      ]);
      return merged.conflicts[0]!;
    };

    await diverge({
      mainBefore: mainBytes,
      mainSide: mainConflictBytes,
      draftBefore: draftBytes,
      draftSide: draftConflictBytes,
    });
    const incoming = await binaryConflict();
    // Bytes cannot be combined as text: only a side can be kept.
    await expect(
      runDohcCli(temp, ["version", "resolve", incoming.conflictId, "--text", "both", "--json"]),
    ).rejects.toThrow();
    await version(temp, "resolve", incoming.conflictId, "--keep", "incoming");
    await switchVersion(temp, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(draftConflictBytes);

    const mainKeepBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xcc, 0x01]);
    const draftKeepBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xdd, 0x02]);
    await diverge({
      mainBefore: draftConflictBytes,
      mainSide: mainKeepBytes,
      draftBefore: draftConflictBytes,
      draftSide: draftKeepBytes,
    });
    const current = await binaryConflict();
    await version(temp, "resolve", current.conflictId, "--keep", "current");

    expect(engineSnapshotBytes(temp.rootPath, "main", "logo.png")).toEqual(mainKeepBytes);
    await switchVersion(temp, "Main");
    await expect
      .poll(() => readWorkspaceBytes(temp.rootPath, "logo.png"), { timeout: 20_000 })
      .toEqual(mainKeepBytes);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a version merges cleanly a second time after it changes the same lines again", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "plan.md", contents: "first\n" }]);
    desktop = await openDesktop(temp);
    await expect
      .poll(() => engineSnapshotText(temp.rootPath, "main", "plan.md"), { timeout: 30_000 })
      .toBe("first\n");
    const draftId = await createVersion(temp, "Draft");

    const editAndMerge = async (contents: string) => {
      await writeWorkspaceFiles(temp, [{ path: "plan.md", contents }]);
      await expect
        .poll(() => engineSnapshotText(temp.rootPath, draftId, "plan.md"), { timeout: 30_000 })
        .toBe(contents);
      return merge(temp, "Draft");
    };

    expect(await editAndMerge("second\n")).toMatchObject({
      mergedFileCount: 1,
      conflictCount: 0,
    });
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("second\n");

    expect(await editAndMerge("third\n")).toMatchObject({
      mergedFileCount: 1,
      conflictCount: 0,
      conflicts: [],
    });
    expect(engineSnapshotText(temp.rootPath, "main", "plan.md")).toBe("third\n");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
