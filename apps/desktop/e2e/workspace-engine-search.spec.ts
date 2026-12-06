import { activityPin } from "../src/testPins";
import { DOCUMENT_END } from "./helpers/keys";
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openAboutPanel,
  openWorkspaceFromFirstRun,
  revealExplorerPath,
  seedWorkspaceManifest,
  waitForFileObjectId,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const SECRET_VALUE = "E2E_INDEX_SECRET_z9y8x7w6";

const requireModule = createRequire(import.meta.url);
const { DatabaseSync } = requireModule("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>;
    };
    close(): void;
  };
};

function dumpSearchIndexTables(rootPath: string): string {
  const db = new DatabaseSync(join(rootPath, ".dohc/engine/engine.db"), {
    readOnly: true,
  });
  try {
    const files = db.prepare("SELECT path, text FROM engine_search_files_fts").all();
    const chats = db.prepare("SELECT thread_id, text FROM engine_search_chat_messages_fts").all();
    return JSON.stringify({ chats, files });
  } finally {
    db.close();
  }
}

test("search finds file content and a chat message; .env.local content never surfaces", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "engine-search-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    // Disk state: one ordinary tracked file plus a `.env.local` (a family
    // member the secret classifier must catch).
    await writeWorkspaceFiles(temp, [
      {
        path: "notes/roadmap.md",
        contents: "# Roadmap\n\nThe galaxy-brain milestone lands next.\n",
      },
      { path: ".env.local", contents: `API_TOKEN=${SECRET_VALUE}\n` },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    expect(workspace.workspaceId).toBe(workspaceId);
    await waitForWorkspaceFile(page, workspaceId, "notes/roadmap.md");
    await waitForFileObjectId(page, workspaceId, "notes/roadmap.md");

    // Seed the chat through the product/daemon boundary. No test-side
    // versioned-text store may open a second writable engine.db connection.
    await revealExplorerPath(page, "notes/roadmap.md");
    await explorerRow(page, "notes/roadmap.md").click();
    await openAboutPanel(page);
    await page.getByTestId("linked-chat-new").click();
    const comment = page.getByTestId("linked-chat-new-composer");
    await comment.fill("Roadmap sync\nLet's settle the quasar sync cadence this week.");
    await comment.press("Enter");
    await expect(page.getByTestId("linked-chat-title")).toContainText("Roadmap sync");
    await expect(page.getByTestId("linked-chat-message-body")).toContainText("quasar sync cadence");

    await page.getByTestId(activityPin("search")).click();
    await expect(page.getByTestId("search-view")).toBeVisible();

    await page.getByTestId("search-input").fill("galaxy-brain");
    await expect(
      page.locator('[data-testid="search-result-group"][data-path="notes/roadmap.md"]'),
    ).toBeVisible({ timeout: 20_000 });

    await page.getByTestId("search-input").fill("quasar");
    const chatGroup = page
      .locator('[data-testid="search-result-group"]')
      .filter({ hasText: "Roadmap sync" });
    await expect(chatGroup).toBeVisible({ timeout: 20_000 });
    await expect(chatGroup.getByTestId("search-group-toggle")).toContainText(", chat");

    await chatGroup.getByTestId("search-result-row").first().click();
    await expect(page.getByTestId("linked-chat-thread")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("linked-chat-title")).toContainText("Roadmap sync");
    await expect(page.getByTestId("linked-chat-message-body")).toContainText("quasar sync cadence");

    await page.getByTestId("search-input").fill(SECRET_VALUE);
    await expect(page.getByTestId("search-empty-state")).toBeVisible({
      timeout: 20_000,
    });

    const dump = dumpSearchIndexTables(temp.rootPath);
    expect(dump).toContain("notes/roadmap.md");
    expect(dump).toContain("quasar sync cadence");
    expect(dump).not.toContain(SECRET_VALUE);
    expect(dump).not.toContain(".env");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a newly saved editor change is searchable before relaunch", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "engine-live-search-e2e";
  const sentinel = "live-search-sentinel-august-30";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await writeWorkspaceFiles(temp, [
      { path: "notes/live.md", contents: "# Live search\n\nBefore the edit.\n" },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/live.md");

    await revealExplorerPath(page, "notes/live.md");
    await explorerRow(page, "notes/live.md").click();
    const editor = page.getByTestId("markdown-editor");
    const saveState = page.getByTestId("markdown-save-state");
    await expect(editor).toBeVisible();
    await expect(page.getByTestId("markdown-edit-toggle")).toHaveCount(0);
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(` ${sentinel}`);
    await expect(editor).toContainText(sentinel);
    await expect(saveState).toHaveAttribute("data-state", "saved", {
      timeout: 20_000,
    });
    await expect
      .poll(
        async () => await readFile(join(temp.rootPath, "notes/live.md"), "utf8").catch(() => ""),
        { timeout: 20_000 },
      )
      .toContain(sentinel);

    await page.getByTestId(activityPin("search")).click();
    await expect(page.getByTestId("search-view")).toBeVisible();
    await page.getByTestId("search-input").fill(sentinel);

    await expect(
      page.locator('[data-testid="search-result-group"][data-path="notes/live.md"]'),
    ).toBeVisible({ timeout: 20_000 });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("search excludes .env content from a workspace with no engine index yet", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      { path: "docs/guide.md", contents: "plainly-findable-needle in prose\n" },
      { path: ".env", contents: `API_TOKEN=${SECRET_VALUE}\n` },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "docs/guide.md");

    await page.getByTestId(activityPin("search")).click();
    await expect(page.getByTestId("search-view")).toBeVisible();

    await page.getByTestId("search-input").fill("plainly-findable-needle");
    await expect(
      page.locator('[data-testid="search-result-group"][data-path="docs/guide.md"]'),
    ).toBeVisible({ timeout: 20_000 });

    await page.getByTestId("search-input").fill(SECRET_VALUE);
    await expect(page.getByTestId("search-empty-state")).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Match case, Whole word, Regex and file filters change an owned workspace's results", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "engine-search-options-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await writeWorkspaceFiles(temp, [
      { path: "notes/case.md", contents: "Zephyr upper\nzephyr lower\nzephyrine longer\n" },
      { path: "docs/ticket.md", contents: "ticket 4242\n" },
      { path: "src/ticket.txt", contents: "ticket abcd\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    expect(workspace.workspaceId).toBe(workspaceId);
    await waitForWorkspaceFile(page, workspaceId, "src/ticket.txt");
    await waitForFileObjectId(page, workspaceId, "src/ticket.txt");

    await page.getByTestId(activityPin("search")).click();
    const input = page.getByTestId("search-input");
    const group = (path: string) =>
      page.locator(`[data-testid="search-result-group"][data-path="${path}"]`);
    const caseRows = group("notes/case.md").getByTestId("search-result-row");
    const expectRows = async (texts: string[]) => {
      await expect(caseRows).toHaveCount(texts.length, { timeout: 20_000 });
      for (const [index, text] of texts.entries()) {
        await expect(caseRows.nth(index)).toContainText(text);
      }
    };

    await input.fill("zephyr");
    await expectRows(["Zephyr upper", "zephyr lower", "zephyrine longer"]);
    await page.getByTestId("search-toggle-case").click();
    await expectRows(["zephyr lower", "zephyrine longer"]);
    await page.getByTestId("search-toggle-case").click();
    await page.getByTestId("search-toggle-word").click();
    await expectRows(["Zephyr upper", "zephyr lower"]);
    await page.getByTestId("search-toggle-word").click();

    await page.getByTestId("search-toggle-regex").click();
    await input.fill(String.raw`ticket \d+`);
    await expect(group("docs/ticket.md")).toBeVisible({ timeout: 20_000 });
    await expect(group("src/ticket.txt")).toHaveCount(0);
    await input.fill("a(");
    await expect(page.getByTestId("search-policy-notice")).toContainText(
      "regular expression or file filter",
      { timeout: 20_000 },
    );
    await page.getByTestId("search-toggle-regex").click();

    await input.fill("ticket");
    await expect(group("src/ticket.txt")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("search-filter-toggle").click();
    await page.getByTestId("search-include").fill("docs/**");
    await expect(group("src/ticket.txt")).toHaveCount(0, { timeout: 20_000 });
    await expect(group("docs/ticket.md")).toBeVisible();
    await page.getByTestId("search-include").fill("");
    await page.getByTestId("search-exclude").fill("docs");
    await expect(group("docs/ticket.md")).toHaveCount(0, { timeout: 20_000 });
    await expect(group("src/ticket.txt")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("search-options.png") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
