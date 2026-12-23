import { holdSystemClipboard } from "./helpers/systemClipboard";
import { DOCUMENT_END } from "./helpers/keys";
import { test, expect, type Page } from "@playwright/test";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { engineDaemonPids, hardKillPid, waitForFreshEngineDaemon } from "./helpers/daemonKill";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import {
  momentTextsForPath,
  replicationOpKindCount,
  replicationOpKindsMentioning,
  textFileTrackedByEngine,
  withEngineDb,
  ydocUpdateCount,
} from "./helpers/engineDb";
import {
  cleanupDesktopWorkspace,
  closeHomeFile,
  closeSettingsIfOpen,
  createTempWorkspace,
  openHomeFile,
  openHomeFilesModal,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

// Editor-on-engine round trip. A rich markdown file edits
// through the engine Y.Doc provider (recordUpdate +
// debounced settle). The load-bearing proof: a
// live edit journals only as ydoc.update — not a duplicate moment.append that
// would collide with the ydoc.update stream on a shared workspace — and
// the .md + engine.db reflect it, and a reopen resumes the rich content. The
// SQLite readers (withEngineDb / ydocUpdateCount / replication* / moment*) live
// in ./helpers/engineDb — shared with workspace-collab-decoupling.spec so the
// load-bearing "no double-journal" scaffolding can never drift.

async function openEngineDoc(
  page: import("@playwright/test").Page,
  path: string,
  { persistOnCanvas = false }: { persistOnCanvas?: boolean } = {},
): Promise<void> {
  if (persistOnCanvas) {
    const addButton = page.getByRole("button", { name: "Add", exact: true });
    if (!(await addButton.isVisible())) {
      await page.getByRole("button", { name: "New canvas", exact: true }).click();
      const nameInput = page.getByLabel("Canvas name");
      const appeared = await Promise.race([
        nameInput.waitFor({ state: "visible", timeout: 15_000 }).then(() => "dialog" as const),
        addButton.waitFor({ state: "visible", timeout: 15_000 }).then(() => "canvas" as const),
      ]);
      if (appeared === "dialog") {
        await nameInput.fill("Proof");
        await page.getByRole("button", { name: "Create", exact: true }).click();
      }
      await expect(addButton).toBeVisible({ timeout: 15_000 });
    }
    await addButton.click();
    await page.getByLabel("Search library").fill(path);
    const basename = path.slice(path.lastIndexOf("/") + 1);
    await page
      .getByRole("button", {
        name: new RegExp(`^Add ${basename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, file`),
      })
      .first()
      .click();
  } else {
    await openHomeFile(page, path);
  }
  // Engine mode has no read/source Edit gate — the WYSIWYG editor is the whole
  // surface. Wait for it to take over so a keystroke can never land on the brief
  // pre-open local editor. A widget shows no Edit toggle while a note opens, so
  // the opening state going away is what says so there.
  await expect(page.getByTestId("markdown-editor")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("markdown-open-state")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("markdown-edit-toggle")).toHaveCount(0, { timeout: 15_000 });
}

function recoveryToast(page: import("@playwright/test").Page) {
  return page.getByTestId("workspace-shell-notice").filter({ hasText: "Text kept in History" });
}

async function restoreRestartTyping(
  desktop: Awaited<ReturnType<typeof launchDesktopApp>>,
  rootPath: string,
  workspaceId: string,
  path: string,
  human: string,
  external: string,
  open: "notice" | "history",
) {
  const { page, app } = desktop;
  let recoveryId = "";
  await expect
    .poll(
      async () => {
        const status = await page.evaluate(async (workspaceId) => {
          const api = (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop;
          return api.getCaptureRecoveryStatus({ workspaceId });
        }, workspaceId);
        recoveryId =
          status.captureRecoveries.find((recovery) => recovery.path === path)?.momentId ?? "";
        return recoveryId;
      },
      { timeout: 30_000 },
    )
    .not.toBe("");
  const detail = await page.evaluate(
    async (input) =>
      (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.readEngineMoment(input),
    { workspaceId, momentId: recoveryId },
  );
  expect(detail.moment?.beforeText).toContain(human);
  expect(detail.moment?.afterText).toContain(external);
  await expect
    .poll(() => momentTextsForPath(rootPath, path))
    .toEqual(expect.arrayContaining([expect.stringContaining(external)]));
  const orders = withEngineDb(
    rootPath,
    (db) =>
      db
        .prepare(
          "SELECT r.moment_order AS recoveryOrder,c.moment_order AS captureOrder FROM moments r JOIN moments c ON c.moment_id=r.metadata_correlation_id WHERE r.moment_id=?",
        )
        .get(recoveryId) as { recoveryOrder: number; captureOrder: number },
  );
  if (!orders) throw new Error("recovery must link to its committed outside capture");
  expect(orders.captureOrder).toBeLessThan(orders.recoveryOrder);
  expect(await readFile(join(rootPath, path), "utf8")).toContain(external);
  if (open === "notice") {
    const toast = recoveryToast(page);
    await expect(toast).toContainText(
      `The file "${path}" changed outside dohc. Your text is saved in History. Open the recovery change and choose Restore.`,
      { timeout: 30_000 },
    );
    await toast.getByTestId("workspace-shell-error-action").click();
    await expect(page.getByTestId("engine-moment-diff-page")).toHaveAttribute(
      "data-moment-id",
      recoveryId,
    );
    await expect(page.getByTestId("engine-diff-source")).toHaveText("Text kept");
  } else {
    await openHomeHistory(page);
    await page
      .locator(`[data-testid="engine-moment-open"][data-moment-id="${recoveryId}"]`)
      .click();
  }
  await expect(page.getByTestId("engine-diff-lines")).toContainText(human);
  await holdSystemClipboard(test.info(), async (remainingMs) => {
    await page.getByTestId("engine-diff-copy-typing").click({ timeout: remainingMs() });
    // Windows hands clipboard text back with CRLF line endings.
    await expect
      .poll(
        async () =>
          (await app.evaluate(({ clipboard }) => clipboard.readText())).replace(/\r\n/g, "\n"),
        { timeout: remainingMs() },
      )
      .toBe(detail.moment?.beforeText);
  });
  const kept = await page.evaluate(
    async (workspaceId) =>
      (
        window as unknown as { dohcDesktop: DohcDesktopBridge }
      ).dohcDesktop.getCaptureRecoveryStatus({ workspaceId }),
    workspaceId,
  );
  expect(kept.captureRecoveries.map((recovery) => recovery.momentId)).toContain(recoveryId);
  await page.getByTestId("engine-diff-restore-file").click();
  await expect(page.getByTestId("engine-diff-restore-status")).toContainText(
    "Restored the earlier state",
  );
  await expect.poll(() => readFile(join(rootPath, path), "utf8")).toContain(human);
  await expect
    .poll(() =>
      page.evaluate(
        async (workspaceId) =>
          (
            window as unknown as { dohcDesktop: DohcDesktopBridge }
          ).dohcDesktop.getCaptureRecoveryStatus({ workspaceId }),
        workspaceId,
      ),
    )
    .toEqual({ captureRecoveries: [], mergeRemovals: [] });
  await expect(recoveryToast(page)).toHaveCount(0);
  const historyModal = page.getByTestId("canvas-home-history-modal");
  if (await historyModal.isVisible()) {
    await historyModal.getByRole("button", { name: "Close", exact: true }).click();
    await expect(historyModal).toHaveCount(0);
    await closeSettingsIfOpen(page);
  }
  const toggle = page.getByTestId("notice-center-toggle");
  if (await toggle.isVisible()) {
    await toggle.click();
    await expect(
      page.locator("[data-notice-row]").filter({ hasText: "Text kept in History" }),
    ).toHaveCount(0);
    await toggle.click();
  }
}

test("moves a to-do with its children and keeps the selection for the next edit", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "Packing.md";
  try {
    await writeWorkspaceFiles(temp, [
      { path, contents: "- [ ] Tickets\n- [ ] Coffee\n  - [x] Cups\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, path);
    await openEngineDoc(page, path);
    const editor = page.getByTestId("markdown-editor");
    await editor.getByText("Coffee", { exact: true }).dblclick({ position: { x: 12, y: 10 } });
    const up = page.getByRole("button", { name: "Move up", exact: true });
    await up.click();
    await expect(up).toBeDisabled();
    await expect(editor.locator("li p")).toHaveText(["Coffee", "Cups", "Tickets"]);
    await page.keyboard.press("ControlOrMeta+Shift+Enter");
    await expect(editor.locator('li[data-checked="true"]')).toHaveCount(2);
    await page.keyboard.press(
      process.platform === "darwin" ? "Control+Meta+ArrowDown" : "Alt+ArrowDown",
    );
    await expect(editor.locator("li p")).toHaveText(["Tickets", "Coffee", "Cups"]);
    await page.keyboard.type("Tea");
    await expect
      .poll(() => readFile(join(temp.rootPath, path), "utf8"), { timeout: 20_000 })
      .toContain("- [ ] Tickets\n- [x] Tea\n  - [x] Cups");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("rich doc edits through the engine Y.Doc: settle lands on .md + engine.db, only ydoc.update journals, reopen resumes", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const sentinel = "Engine-journaled sentence, no double capture.";

  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/rich.md", contents: "# Rich\n\nBase paragraph.\n" },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;

    // No websocket may ever open — the engine provider is relay-free.
    const webSockets: string[] = [];
    page.on("websocket", (ws) => webSockets.push(ws.url()));

    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/rich.md");

    await openEngineDoc(page, "notes/rich.md");

    const editor = page.getByTestId("markdown-editor");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(sentinel);

    await expect
      .poll(
        async () => await readFile(join(temp.rootPath, "notes/rich.md"), "utf8").catch(() => ""),
        {
          timeout: 20_000,
        },
      )
      .toContain(sentinel);

    await expect.poll(() => ydocUpdateCount(temp.rootPath), { timeout: 20_000 }).toBeGreaterThan(0);
    await expect
      .poll(
        () => momentTextsForPath(temp.rootPath, "notes/rich.md").some((t) => t.includes(sentinel)),
        {
          timeout: 20_000,
        },
      )
      .toBe(true);

    // The load-bearing assertion: the edit replicates as ydoc.update ops, and
    // the watcher's observation of the settle's own.md write was deferred — so
    // the typed sentence never became a moment.append (a double-journal that
    // would collide on a shared workspace). Since a ydoc.update payload is
    // opaque, the sentinel plaintext must appear in NO replication op at all.
    // A LOCAL workspace journals no outbound replication ops at
    // all (emit_outbound requires Regime::Replicated), so on this fixture the
    // replication-op assertions below are structural only — the LOAD-BEARING
    // double-journal check is the moments table: the settle projects exactly
    // one sentinel moment, and a capture re-observing the settle's own.md
    // self-write would append a second.
    expect(
      momentTextsForPath(temp.rootPath, "notes/rich.md").filter((t) => t.includes(sentinel)),
    ).toHaveLength(1);
    const opKindsWithSentinel = replicationOpKindsMentioning(temp.rootPath, sentinel);
    expect(opKindsWithSentinel).not.toContain("moment.append");
    expect(opKindsWithSentinel).toEqual([]);
    expect(replicationOpKindCount(temp.rootPath, "conflict.open")).toBe(0);
    expect(webSockets).toEqual([]);

    // Reopen resumes the rich content (a replicated doc never prunes; it resumes
    // from its CRDT lineage / the projected .md).
    await closeHomeFile(page);
    await openEngineDoc(page, "notes/rich.md");
    await expect(page.getByTestId("markdown-editor")).toContainText(sentinel);

    // "View markdown as source": the header toggle flips to a READ-ONLY
    // projection of the engine Y.Doc through the same yDocToMarkdown the
    // settle uses — raw markup (the `#` the editor renders as a heading) is
    // visible as text, and the surface refuses edits (the derived markdown
    // cache must never become an editable source of truth).
    await page.getByTestId("markdown-source-toggle").click();
    const sourceView = page.getByTestId("markdown-source-view");
    await expect(sourceView).toBeVisible();
    await expect(sourceView).toContainText("# Rich");
    await expect(sourceView).toContainText(sentinel);
    await expect(sourceView.locator(".cm-content")).toHaveAttribute("contenteditable", "false");
    // The WYSIWYG editor is hidden, not unmounted (undo/cursor survive).
    await expect(page.getByTestId("markdown-editor")).toBeHidden();
    await page.getByTestId("markdown-source-toggle").click();
    await expect(page.getByTestId("markdown-editor")).toBeVisible();
    await expect(page.getByTestId("markdown-editor")).toContainText(sentinel);

    // The edit is in the home's History as yours. Restore undoes it on disk,
    // Undo puts it back, and the reopened note shows each state.
    await closeHomeFile(page);
    const historyModal = await openHomeHistory(page);
    const edit = historyModal
      .locator('[data-testid="engine-moment-open"][data-moment-path="notes/rich.md"]')
      .first();
    await expect(edit.getByTestId("engine-moment-source")).toHaveText("You");
    await edit.click();
    const history = page.getByTestId("engine-moment-diff-page");
    await expect(history.getByTestId("engine-diff-lines")).toContainText(sentinel);
    const saved = () => readFile(join(temp.rootPath, "notes/rich.md"), "utf8");
    const edited = await saved();
    await history.getByTestId("engine-diff-restore-file").click();
    await expect.poll(saved).toBe("# Rich\n\nBase paragraph.\n");
    await history.getByTestId("engine-diff-undo-restore").click();
    await expect.poll(saved).toBe(edited);
    await historyModal.getByRole("button", { name: "Close", exact: true }).click();
    await expect(historyModal).toHaveCount(0);
    await closeSettingsIfOpen(page);
    await openEngineDoc(page, "notes/rich.md");
    await expect(page.getByTestId("markdown-editor")).toContainText(sentinel);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

async function quitDesktop(desktop: Awaited<ReturnType<typeof launchDesktopApp>>) {
  const startedAt = process.hrtime.bigint();
  const exited = new Promise<{ exitedAt: bigint; exitCode: number | null }>((resolve) =>
    desktop.app
      .process()
      .once("exit", (exitCode) => resolve({ exitedAt: process.hrtime.bigint(), exitCode })),
  );
  const streamsClosed = new Promise<void>((resolve) =>
    desktop.app.process().once("close", () => resolve()),
  );
  await desktop.app.evaluate(({ app }) => {
    process.env.DOHC_TEST_QUIT_TIMING = "1";
    app.quit();
  });
  const { exitedAt, exitCode } = await exited;
  // Child-process close follows stdout drain, so the main-process mark is complete.
  await streamsClosed;
  const output = desktop.logs
    .filter((entry) => entry.source === "main" && entry.level === "stdout")
    .map((entry) => entry.text)
    .join("");
  const marks = [...output.matchAll(/DOHC_TEST_WILL_QUIT:(\d+)/g)];
  expect(marks).toHaveLength(1);
  const willQuitToExitMs = Number(exitedAt - BigInt(marks[0]![1]!)) / 1e6;
  await test.info().attach("quit-duration", {
    body: JSON.stringify({
      requestToExitMs: Number(exitedAt - startedAt) / 1e6,
      willQuitToExitMs,
      exitCode,
      budgetMs: 6000,
      budgetStartsAt: "will-quit",
      budgetMarginMs: 6000 - willQuitToExitMs,
    }),
    contentType: "application/json",
  });
  await desktop.close();
}

test("@restart-durability-idle-external an external edit to an idle open document is imported after restart", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/rich.md", contents: "# Rich\n\nBase paragraph.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const workspace = await openWorkspaceFromFirstRun(desktop.page, temp);
    await waitForWorkspaceFile(desktop.page, workspace.workspaceId, "notes/rich.md");
    await openEngineDoc(desktop.page, "notes/rich.md", { persistOnCanvas: true });
    await writeWorkspaceFiles(temp, [
      { path: "notes/rich.md", contents: "# Rich\n\nWritten outside dohc.\n" },
    ]);
    await quitDesktop(desktop);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(
      "Written outside dohc.",
    );
    await expect
      .poll(() => momentTextsForPath(temp.rootPath, "notes/rich.md"))
      .toEqual(expect.arrayContaining([expect.stringContaining("Written outside dohc.")]));
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

async function recoveredSiblings(
  rootPath: string,
  folder: string,
  stem: string,
): Promise<string[]> {
  const prefix = `${stem} (recovered `;
  const names = await readdir(join(rootPath, folder));
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith(".md"))
    .map((name) => `${folder}/${name}`);
}

const restartTypingFixture = {
  path: "notes/rich.md",
  base: "# Rich\n\nBase paragraph.\n",
  human: "Human continued typing in the open document.",
  external: "External agent wrote this straight to disk while the editor was open.",
};
const holdAutomaticSettle = { DOHC_TEST_YDOC_SETTLE_DEBOUNCE_MS: "600000" };

async function overlapTypingWithOutsideWrite(
  page: Page,
  temp: TempWorkspace,
  workspaceId: string,
  persistOnCanvas: boolean,
) {
  const { path, base, human, external } = restartTypingFixture;
  await waitForWorkspaceFile(page, workspaceId, path);
  await openEngineDoc(page, path, { persistOnCanvas });
  const editor = page.getByTestId("markdown-editor");
  const saveState = page.getByTestId("markdown-save-state");
  await expect(editor).toContainText("Base paragraph.");
  await expect(saveState).toHaveAttribute("data-state", "saved");
  await editor.click();
  await page.keyboard.press(DOCUMENT_END);
  const journaled = ydocUpdateCount(temp.rootPath);
  await page.keyboard.insertText(human);
  await expect.poll(() => ydocUpdateCount(temp.rootPath)).toBeGreaterThan(journaled);
  expect(await readFile(join(temp.rootPath, path), "utf8")).toBe(base);

  await writeWorkspaceFiles(temp, [{ path, contents: `# Rich\n\n${external}\n` }]);
  await expect(page.getByTestId("changed-outside-notice")).toBeVisible();
  await expect(
    page.evaluate(
      (input) =>
        (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.retryEngineYDocSave(
          input,
        ),
      { workspaceId, path },
    ),
  ).rejects.toThrow("conflict-stale-target");
  await expect(saveState).toHaveAttribute("data-state", /^(error|changed-on-disk)$/);
}

test("@restart-durability-overlapping-typing overlapping typing on an externally edited document survives restart as a recovered copy", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const { path, base, human, external } = restartTypingFixture;
  try {
    await writeWorkspaceFiles(temp, [{ path, contents: base }]);
    desktop = await launchDesktopApp({ workspace: temp, env: holdAutomaticSettle });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await overlapTypingWithOutsideWrite(page, temp, workspace.workspaceId, true);
    expect(await readFile(join(temp.rootPath, path), "utf8")).toContain(external);
    await expect(page.getByTestId("markdown-editor")).toContainText(human);
    await quitDesktop(desktop);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await waitForWorkspaceFile(desktop.page, workspace.workspaceId, path);
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(external);
    await expect(desktop.page.getByTestId("markdown-save-state")).toHaveAttribute(
      "data-state",
      "saved",
    );
    expect(await readFile(join(temp.rootPath, path), "utf8")).toBe(`# Rich\n\n${external}\n`);
    await expect.poll(() => recoveredSiblings(temp.rootPath, "notes", "rich")).toHaveLength(1);
    const [recovered] = await recoveredSiblings(temp.rootPath, "notes", "rich");
    const copy = await readFile(join(temp.rootPath, recovered!), "utf8");
    expect(copy.split("\n").filter((line) => line.length > 0)).toEqual([
      "# Rich",
      `Base paragraph.${human}`,
    ]);
    await waitForWorkspaceFile(desktop.page, workspace.workspaceId, recovered!);
    const filesModal = await openHomeFilesModal(desktop.page);
    await expect(
      filesModal.locator(`[data-testid="home-file-row"][data-path="${recovered!}"]`),
    ).toBeVisible();
    await filesModal.getByRole("button", { name: "Close", exact: true }).click();
    await expect(filesModal).toHaveCount(0);
    await closeSettingsIfOpen(desktop.page);
    expect(momentTextsForPath(temp.rootPath, recovered!)).toEqual([copy]);
    await restoreRestartTyping(
      desktop,
      temp.rootPath,
      workspace.workspaceId,
      path,
      human,
      external,
      "notice",
    );
    await openHomeHistory(desktop.page);
    const recoveredRow = desktop.page
      .locator(`[data-testid="engine-moment-open"][data-moment-path="${recovered!}"]`)
      .first();
    await expect(recoveredRow).toContainText(
      `Recovered unsaved edits from ${path} after a later write changed the file.`,
    );
    await expect(recoveredRow.getByTestId("engine-moment-source")).toHaveText("You");
    await quitDesktop(desktop);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@restart-durability-capture-before-reopen kept typing survives capture before the renderer reopens after restart", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const { path, base, human, external } = restartTypingFixture;
  try {
    await writeWorkspaceFiles(temp, [{ path, contents: base }]);
    desktop = await launchDesktopApp({ workspace: temp, env: holdAutomaticSettle });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await overlapTypingWithOutsideWrite(page, temp, workspace.workspaceId, false);
    expect(await readFile(join(temp.rootPath, path), "utf8")).toContain(external);
    await expect(page.getByTestId("markdown-editor")).toContainText(human);
    await quitDesktop(desktop);
    // Open with no persisted canvas card so capture has no renderer lease before reopen.
    desktop = await launchDesktopApp({
      workspace: { ...temp, baseDir: join(temp.baseDir, "fresh-profile") },
    });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await expect(desktop.page.getByTestId("markdown-editor")).toHaveCount(0);
    // This existing read flushes capture before an editor can hold a lease.
    await desktop.page.evaluate(
      async ({ workspaceId, path }) => {
        const api = (
          window as unknown as {
            dohcDesktop: {
              chatFileMentionsPage(input: {
                workspaceId: string;
                subject: { path: string };
              }): Promise<unknown>;
            };
          }
        ).dohcDesktop;
        await api.chatFileMentionsPage({ workspaceId, subject: { path } });
      },
      { workspaceId: workspace.workspaceId, path },
    );
    await expect(desktop.page.getByTestId("markdown-editor")).toHaveCount(0);
    await openEngineDoc(desktop.page, path);
    await waitForWorkspaceFile(desktop.page, workspace.workspaceId, path);
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(external);
    await expect(desktop.page.getByTestId("markdown-save-state")).toHaveAttribute(
      "data-state",
      "saved",
    );
    expect(await readFile(join(temp.rootPath, path), "utf8")).toBe(`# Rich\n\n${external}\n`);
    await expect.poll(() => recoveredSiblings(temp.rootPath, "notes", "rich")).toHaveLength(1);
    const [recovered] = await recoveredSiblings(temp.rootPath, "notes", "rich");
    const copy = await readFile(join(temp.rootPath, recovered!), "utf8");
    expect(copy.split("\n").filter((line) => line.length > 0)).toEqual([
      "# Rich",
      `Base paragraph.${human}`,
    ]);
    await closeHomeFile(desktop.page);
    await restoreRestartTyping(
      desktop,
      temp.rootPath,
      workspace.workspaceId,
      path,
      human,
      external,
      "history",
    );
    await quitDesktop(desktop);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@restart-durability-engine-outage typing during an engine outage saves once the engine is back, with no more typing", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "notes/restart.md";
  // A save replaces the file, so a read can land while it is briefly absent.
  const onDisk = () => readFile(join(temp.rootPath, path), "utf8").catch(() => "");
  try {
    await writeWorkspaceFiles(temp, [{ path, contents: "# Restart\n\nBase paragraph.\n" }]);
    // The relaunch waits until the Page has given up on the killed engine, as
    // a slow engine start does.
    desktop = await launchDesktopApp({
      workspace: temp,
      env: { DOHC_TEST_ENGINE_RESTART_BACKOFF_MS: "8000" },
    });
    const { page, logs } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, path);
    await openEngineDoc(page, path);
    const editor = page.getByTestId("markdown-editor");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.insertText(" First.");
    await expect.poll(onDisk).toContain("Base paragraph. First.");

    const appPid = desktop.app.process().pid!;
    const before = await engineDaemonPids(appPid);
    expect(before.length).toBeGreaterThan(0);
    for (const pid of before) await hardKillPid(pid);
    const unsaved = () =>
      logs.filter((entry) => entry.text.includes(`Y.Doc local update of ${path} failed`)).length;
    await page.keyboard.insertText(" During outage.");
    await expect.poll(unsaved).toBe(1);
    await page.keyboard.insertText(" Still down.");
    await expect.poll(unsaved).toBe(2);
    await waitForFreshEngineDaemon(appPid, before, 60_000);

    // Nothing more is typed: the engine's return alone saves what it missed.
    await expect
      .poll(onDisk, { timeout: 45_000 })
      .toContain("Base paragraph. First. During outage. Still down.");
    await expect(page.getByTestId("markdown-save-state")).toHaveAttribute("data-state", "saved");
    await expect(editor).toContainText("First. During outage. Still down.");
    await quitDesktop(desktop);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a text file saved while History's engine is down still saves to disk", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "notes/plan.txt";
  const onDisk = () => readFile(join(temp.rootPath, path), "utf8").catch(() => "");
  try {
    await writeWorkspaceFiles(temp, [{ path, contents: "Plan\n" }]);
    // The engine stays down long enough for the save to happen before it returns.
    desktop = await launchDesktopApp({
      workspace: temp,
      env: { DOHC_TEST_ENGINE_RESTART_BACKOFF_MS: "30000" },
    });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, path);
    await openHomeFile(page, path);
    const content = page.getByTestId("view-text-editor").locator(".cm-content");
    await expect(content).toHaveAttribute("contenteditable", "true");

    const appPid = desktop.app.process().pid!;
    const before = await engineDaemonPids(appPid);
    expect(before.length).toBeGreaterThan(0);
    for (const pid of before) await hardKillPid(pid);
    await expect.poll(() => engineDaemonPids(appPid)).toEqual([]);

    await content.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.insertText("Saved while the engine was down.");
    await page.keyboard.press("ControlOrMeta+s");
    await expect.poll(onDisk, { timeout: 15_000 }).toBe("Plan\nSaved while the engine was down.");
    await expect(page.getByTestId("view-text-save-state")).toHaveAttribute("data-state", "saved");
    expect(await engineDaemonPids(appPid)).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("renaming a property of a live document keeps its place and comments through save and reopen", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const files = [
    {
      path: "trip.md",
      to: "cost",
      source: 1,
      written:
        '---\n# Monthly\nbudget:  100 # euros\n# Wi-Fi password\n"wifi": hunter2\n---\n\n# Trip\n\nBase paragraph.\n',
      renamed:
        '---\n# Monthly\ncost:  100 # euros\n# Wi-Fi password\n"wifi": hunter2\n---\n\n# Trip\n\nBase paragraph.\n',
    },
    {
      // The pills show every line, so the properties offer no Source button.
      path: "plan.md",
      to: "yearly",
      source: 0,
      written: "---\nbudget: 100\nwifi: hunter2\n---\n\n# Plan\n\nBase paragraph.\n",
      renamed: "---\nyearly: 100\nwifi: hunter2\n---\n\n# Plan\n\nBase paragraph.\n",
    },
  ];
  const fileText = (path: string) => readFile(join(temp.rootPath, path), "utf8");
  // An open document stays mounted while hidden, so read the visible panel.
  const panel = (page: import("@playwright/test").Page) =>
    page.locator('[data-testid="properties-panel"]:visible');
  const names = (page: import("@playwright/test").Page) =>
    panel(page)
      .getByTestId("property-key")
      .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  try {
    await writeWorkspaceFiles(
      temp,
      files.map(({ path, written }) => ({ path, contents: written })),
    );
    desktop = await launchDesktopApp({ workspace: temp });
    const workspace = await openWorkspaceFromFirstRun(desktop.page, temp);
    for (const { path, to, renamed, source } of files) {
      await waitForWorkspaceFile(desktop.page, workspace.workspaceId, path);
      await openEngineDoc(desktop.page, path);
      await expect(panel(desktop.page).getByTestId("properties-source")).toHaveCount(source);
      const name = panel(desktop.page).getByLabel("Property 1 name");
      await expect(name).toHaveValue("budget");
      await name.fill("");
      // One key at a time, as a person types: each letter renames the property.
      await name.pressSequentially(to);
      await expect.poll(() => fileText(path), { timeout: 20_000 }).toBe(renamed);
      expect(await names(desktop.page)).toEqual([to, "wifi"]);
      await closeHomeFile(desktop.page);
    }
    await quitDesktop(desktop);

    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    for (const { path, to, renamed } of files) {
      await waitForWorkspaceFile(desktop.page, workspace.workspaceId, path);
      await openEngineDoc(desktop.page, path);
      await expect(panel(desktop.page).getByLabel(`Property ${to} value`)).toHaveValue("100");
      expect(await names(desktop.page)).toEqual([to, "wifi"]);
      expect(await fileText(path)).toBe(renamed);
      await closeHomeFile(desktop.page);
    }
    await quitDesktop(desktop);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// A version op while a rich doc is live must settle + close the session
// first. Otherwise the live session keeps its old versionId and a later
// settle writes a stale projection into the now-active version
// (two-canonical / two-lineage corruption). Here a version is created through
// the product bridge while the editor is open; the app flushes the in-flight
// edit and releases the session before materializing.
test("creating a version while a rich doc is live flushes + closes the session (no stale projection, edit preserved)", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const sentinel = "Edit that a version op must flush before switching.";

  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/rich.md", contents: "# Rich\n\nBase paragraph.\n" },
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;

    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/rich.md");
    await openEngineDoc(page, "notes/rich.md");

    const editor = page.getByTestId("markdown-editor");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(sentinel);

    // Create a version through the bridge while the doc is still live. The main-
    // process version op awaits settleAndCloseLiveYDocSessions first — the call
    // only resolves after the live session flushed + released.
    const created = await page.evaluate(async (workspaceId) => {
      const api = (
        window as unknown as {
          dohcDesktop: {
            createWorkspaceVersion(p: { workspaceId: string; name: string }): Promise<unknown>;
          };
        }
      ).dohcDesktop;
      await api.createWorkspaceVersion({ workspaceId, name: "snapshot" });
      return true;
    }, workspace.workspaceId);
    expect(created).toBe(true);

    await expect
      .poll(
        () => momentTextsForPath(temp.rootPath, "notes/rich.md").some((t) => t.includes(sentinel)),
        {
          timeout: 20_000,
        },
      )
      .toBe(true);
    expect(await readFile(join(temp.rootPath, "notes/rich.md"), "utf8")).toContain(sentinel);

    expect(
      withEngineDb(temp.rootPath, (db) =>
        Number(
          (db.prepare("SELECT COUNT(*) AS n FROM versions").get() as { n: number } | undefined)
            ?.n ?? 0,
        ),
      ),
    ).toBeGreaterThanOrEqual(2);

    // Reopening the doc works cleanly (the reservation was released — no leaked
    // single-canonical) and still shows the edit.
    await closeHomeFile(page);
    await openEngineDoc(page, "notes/rich.md");
    await expect(page.getByTestId("markdown-editor")).toContainText(sentinel);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a save that puts a text file back as it was adds no History row", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const path = "notes/plan.txt";
  const rows = () => momentTextsForPath(temp.rootPath, path);
  try {
    await writeWorkspaceFiles(temp, [{ path, contents: "Plan\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, path);
    await expect.poll(() => rows().length, { timeout: 60_000 }).toBeGreaterThan(0);
    const before = rows().length;
    await openHomeFile(page, path);
    const content = page.getByTestId("view-text-editor").locator(".cm-content");
    await expect(content).toHaveAttribute("contenteditable", "true");

    // A letter typed and taken back saves the text as it was.
    await content.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.insertText("x");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ControlOrMeta+s");
    // A real change saves after it, so its row shows the first save is done.
    await page.keyboard.insertText("Done.");
    await page.keyboard.press("ControlOrMeta+s");
    await expect
      .poll(() => rows().some((text) => text.includes("Done.")), { timeout: 15_000 })
      .toBe(true);
    expect(rows()).toHaveLength(before + 1);
    expect(await readFile(join(temp.rootPath, path), "utf8")).toBe("Plan\nDone.");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

for (const outside of [
  "changed while dohc was closed",
  "deleted",
  "deleted while dohc was closed",
]) {
  test(`a note saved in dohc and ${outside} shows that in History`, async () => {
    test.setTimeout(180_000);
    const temp = await createTempWorkspace();
    let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
    const path = "notes/plan.txt";
    const rows = () => momentTextsForPath(temp.rootPath, path);
    try {
      await writeWorkspaceFiles(temp, [{ path, contents: "Plan\n" }]);
      desktop = await launchDesktopApp({ workspace: temp });
      const { page } = desktop;
      const workspace = await openWorkspaceFromFirstRun(page, temp);
      await waitForWorkspaceFile(page, workspace.workspaceId, path);
      await expect.poll(() => rows().length, { timeout: 60_000 }).toBeGreaterThan(0);
      await openHomeFile(page, path);
      const content = page.getByTestId("view-text-editor").locator(".cm-content");
      await expect(content).toHaveAttribute("contenteditable", "true");
      await content.click();
      await page.keyboard.press(DOCUMENT_END);
      await page.keyboard.insertText("Saved in dohc.");
      await page.keyboard.press("ControlOrMeta+s");
      await expect
        .poll(() => rows().some((text) => text.includes("Saved in dohc.")), { timeout: 15_000 })
        .toBe(true);
      await closeHomeFile(page);

      if (outside === "deleted") {
        await rm(join(temp.rootPath, path));
      } else {
        await quitDesktop(desktop);
        desktop = null;
        if (outside === "deleted while dohc was closed") await rm(join(temp.rootPath, path));
        else await writeWorkspaceFiles(temp, [{ path, contents: "Changed while closed.\n" }]);
        desktop = await launchDesktopApp({ workspace: temp });
        await openWorkspaceFromFirstRun(desktop.page, temp);
      }
      if (outside === "changed while dohc was closed") {
        await expect
          .poll(() => rows().some((text) => text.includes("Changed while closed.")), {
            timeout: 20_000,
          })
          .toBe(true);
      } else {
        await expect
          .poll(() => textFileTrackedByEngine(temp.rootPath, path), { timeout: 20_000 })
          .toBe(false);
      }
    } finally {
      await cleanupDesktopWorkspace(desktop, temp);
    }
  });
}

for (const outside of ["changed", "deleted"] as const) {
  test(`a note renamed in dohc and ${outside} while dohc was closed shows that in History`, async () => {
    test.setTimeout(180_000);
    const temp = await createTempWorkspace();
    let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
    const from = "notes/plan.txt";
    const to = "notes/renamed.txt";
    try {
      await writeWorkspaceFiles(temp, [{ path: from, contents: "Plan\n" }]);
      desktop = await launchDesktopApp({ workspace: temp });
      const workspace = await openWorkspaceFromFirstRun(desktop.page, temp);
      await waitForWorkspaceFile(desktop.page, workspace.workspaceId, from);
      await expect
        .poll(() => momentTextsForPath(temp.rootPath, from).length, { timeout: 60_000 })
        .toBeGreaterThan(0);
      await desktop.page.evaluate(
        (input) =>
          (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.moveWorkspacePath(
            input,
          ),
        { workspaceId: workspace.workspaceId, fromPath: from, toPath: to },
      );
      await expect
        .poll(() => textFileTrackedByEngine(temp.rootPath, to), { timeout: 20_000 })
        .toBe(true);

      await quitDesktop(desktop);
      desktop = null;
      if (outside === "deleted") await rm(join(temp.rootPath, to));
      else await writeWorkspaceFiles(temp, [{ path: to, contents: "Changed while closed.\n" }]);
      desktop = await launchDesktopApp({ workspace: temp });
      await openWorkspaceFromFirstRun(desktop.page, temp);
      if (outside === "changed") {
        await expect
          .poll(
            () =>
              momentTextsForPath(temp.rootPath, to).some((text) =>
                text.includes("Changed while closed."),
              ),
            { timeout: 20_000 },
          )
          .toBe(true);
      } else {
        await expect
          .poll(() => textFileTrackedByEngine(temp.rootPath, to), { timeout: 20_000 })
          .toBe(false);
      }
    } finally {
      await cleanupDesktopWorkspace(desktop, temp);
    }
  });
}
