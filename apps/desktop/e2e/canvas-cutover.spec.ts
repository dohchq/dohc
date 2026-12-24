import { expect, test } from "@playwright/test";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { randomBytes } from "node:crypto";
import { copyFile, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Layout } from "../src/canvasLayout";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { startServerProxy } from "./helpers/selfHostOnboarding";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  closeCanvasSyncSettings,
  closeHomeFile,
  closeSettingsIfOpen,
  createTempWorkspace,
  createCanvas,
  openCanvasSyncSettings,
  openHomeFile,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-cutover Markdown opens ready to type and reopens as an ordinary file", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toBeFocused();
    await button("Add").hover();
    await button("Note").click();
    // Typing at once, before the note exists, keeps every key.
    await page.keyboard.type("Pick up the prints", { delay: 30 });
    const card = page.locator('[data-cv-kind="file"]');
    const editor = card.getByTestId("markdown-editor");
    await expect(editor).toBeFocused();
    await page.keyboard.type(" on Friday");
    // The source shortcut answers on a canvas page that has focus, and toggles back.
    await page.keyboard.press("Control+/");
    await expect(card.getByTestId("view-markdown-source")).toBeVisible();
    await page.keyboard.press("Control+/");
    await expect(card.getByTestId("view-markdown-source")).toBeHidden();
    const line = editor.getByText("Pick up the prints on Friday");
    await line.hover();
    await line.dblclick({ position: { x: 8, y: 10 } });
    expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe("Pick");
    await expect(card.getByTestId("page-title")).toBeHidden();
    await card.locator(".cv-grip").dblclick();
    await expect(card.getByTestId("page-title")).toBeVisible();
    await button("Back to canvas").click();
    await button("Add").click();
    await page
      .getByRole("dialog", { name: "Add to canvas" })
      .getByRole("button", { name: "Note", exact: true })
      .click();
    const secondCard = card.filter({ hasText: "Untitled 2" });
    const second = secondCard.getByTestId("markdown-editor");
    await secondCard.waitFor({ state: "attached" });
    await page.keyboard.press("Space");
    await expect(second).toBeFocused();
    await page.keyboard.type("Bring envelopes");
    const folder = (await readdir(workspace.rootPath)).find((name) => name.startsWith("canvas-"))!;
    const path = (name: string) => join(workspace.rootPath, folder, name);
    await expect.poll(() => readFile(path("Untitled.md"), "utf8")).toContain("on Friday");
    await expect.poll(() => readFile(path("Untitled 2.md"), "utf8")).toContain("Bring envelopes");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    const layout = Layout.parse(JSON.parse(await readFile(path("canvas.dohc.json"), "utf8")));
    const first = layout.cards.find((c) => c.reference !== "room")!;
    expect(first.sticky).toBeUndefined();
    first.sticky = true;
    // A card type from a newer dohc must not block the lookup for the others or be dropped,
    // and an inline browser card renders without going through work-reference lookup.
    const newer = {
      id: crypto.randomUUID(),
      reference: "map",
      z: 9,
      bounds: { x: 2000, y: 0, width: 540, height: 560 },
      map: { zoom: 3 },
    };
    const browser = {
      id: crypto.randomUUID(),
      reference: "browser",
      z: 10,
      bounds: { x: 2600, y: 0, width: 540, height: 560 },
      browser: { url: "https://example.com", profile: "default" },
    };
    const known = layout.cards.length;
    await writeFile(
      path("canvas.dohc.json"),
      JSON.stringify({ ...layout, cards: [...layout.cards, newer, browser] }),
    );
    desktop = await launchDesktopApp({ workspace });
    const restored = desktop.page.locator(`[data-cv-id="${first.id}"]`);
    await expect(restored.getByTestId("markdown-editor")).toContainText("on Friday");
    await expect(restored).toHaveCSS("width", first.bounds.width + "px");
    await expect(restored.getByTestId("markdown-editor")).not.toBeFocused();
    await expect(desktop.page.getByText("Bring envelopes")).toBeVisible();
    await expect(
      desktop.page.locator(`[data-cv-id="${browser.id}"][data-cv-kind="browser"]`),
    ).toContainText("https://example.com");
    await expect(desktop.page.locator("[data-cv-id]")).toHaveCount(known + 1);
    const note = desktop.page.locator('[data-cv-kind="file"]', { hasText: "Bring envelopes" });
    await note.getByRole("button", { name: "Widget settings" }).click();
    await desktop.page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    await expect(desktop.page.locator("[data-cv-id]")).toHaveCount(known);
    await expect
      .poll(async () => JSON.parse(await readFile(path("canvas.dohc.json"), "utf8")).cards)
      .toHaveLength(known + 1);
    const saved = JSON.parse(await readFile(path("canvas.dohc.json"), "utf8"));
    expect(saved.cards).toContainEqual(newer);
    expect(saved.cards).toContainEqual(browser);
    // The removed note stays off the canvas when it opens again.
    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    await expect(desktop.page.getByText("Pick up the prints on Friday")).toBeVisible();
    await expect(desktop.page.locator("[data-cv-id]")).toHaveCount(known);
    await expect(desktop.page.getByText("Bring envelopes")).toBeHidden();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

type Bridge = Pick<
  DohcDesktopBridge,
  | "createRelayShare"
  | "listChatChannels"
  | "listShareProposals"
  | "readShareProposalChanges"
  | "readShareProposalFileContent"
  | "settleShareProposal"
  | "openSharedView"
  | "refreshSharedView"
  | "mountShare"
  | "getSyncStatus"
  | "getWorkspaceRegistry"
>;

// A rename can preserve the file's identity. Copying and deleting leaves a new file to choose.
async function replaceWithCopy(root: string, from: string, to: string) {
  await copyFile(join(root, from), join(root, to));
  await rm(join(root, from));
}

test("@canvas-cutover @canvas-relink a widget whose file was replaced outside dohc points at the file chosen again", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Price list.txt", contents: "Tote bag 12\n" },
      { path: "Notes.txt", contents: "Bring tape\n" },
      { path: "demo/index.html", contents: "<!doctype html><title>Demo</title><main>Demo</main>" },
    ]);
    await writeFile(
      join(workspace.rootPath, "Flyer.pdf"),
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\n" +
        "trailer << /Root 1 0 R >>\n%%EOF\n",
    );
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    const placeFromFiles = async (name: string) => {
      const library = page.getByRole("dialog", { name: "Add to canvas" });
      await library
        .getByRole("navigation", { name: "Categories" })
        .getByRole("button", { name: "Files", exact: true })
        .click();
      await library.getByRole("button", { name: new RegExp(`^Preview ${name}`) }).click();
      await library.getByRole("button", { name: "Add to canvas", exact: true }).click();
      await expect(library).toBeHidden();
    };
    const placed = async (file: string, name: string) => {
      await button("Add").click();
      await placeFromFiles(file);
      const card = page.locator("[data-cv-id]").filter({ hasText: name });
      await expect(card).toHaveAttribute("data-cv-kind", "file");
      const widget = page.locator(`[data-cv-id="${await card.getAttribute("data-cv-id")}"]`);
      // The widget goes straight to Unavailable, without first failing to read the old name.
      await widget.evaluate((element) => {
        const seen = window as Window & { sawReadError?: string };
        new MutationObserver(() => {
          if (/could not (read|confirm)/i.test(element.textContent ?? ""))
            seen.sawReadError ??= element.textContent ?? "";
        }).observe(element, { subtree: true, childList: true, characterData: true });
      });
      return widget;
    };
    const sawReadError = () =>
      page.evaluate(() => (window as Window & { sawReadError?: string }).sawReadError);
    const notes = await placed("Notes.txt", "Notes");
    const widget = await placed("Price list.txt", "Price list");
    const flyer = await placed("Flyer.pdf", "Flyer");
    await expect(flyer).toContainText("1 / 1");

    await replaceWithCopy(workspace.rootPath, "Price list.txt", "Prices.txt");
    await expect(widget).toHaveAttribute("data-cv-kind", "unavailable");
    await expect(widget).toContainText("If you moved or renamed this item, choose it again");
    // A second missing file must also go straight to Unavailable.
    await replaceWithCopy(workspace.rootPath, "Flyer.pdf", "Poster.pdf");
    await expect(flyer).toHaveAttribute("data-cv-kind", "unavailable");
    // A file deleted while other widgets are Unavailable goes the same way.
    await rm(join(workspace.rootPath, "Notes.txt"));
    await expect(notes).toHaveAttribute("data-cv-kind", "unavailable");
    expect(await sawReadError()).toBeUndefined();
    // Placing the flyer can pan the earlier widgets out of view.
    await button("Fit to canvas").click();
    await widget.getByRole("button", { name: "Choose again", exact: true }).click();
    await placeFromFiles("Prices.txt");

    await expect(widget).toHaveAttribute("data-cv-kind", "file");
    await expect(widget).toContainText("Prices");
    await expect(page.locator('[data-cv-kind="file"]')).toHaveCount(1);
    const notice = page.getByTestId("workspace-shell-notice");
    await expect(notice).toContainText("Changed the widget to Prices.txt.");
    // An edit outside dohc still shows on the widget.
    await writeFile(join(workspace.rootPath, "Prices.txt"), "Tote bag 14\n");
    await expect(widget).toContainText("Tote bag 14");
    await notice.getByRole("button", { name: "Undo" }).click();
    await expect(widget).toHaveAttribute("data-cv-kind", "unavailable");

    // Undo could close an app in use, so choosing one offers none.
    await notes.getByRole("button", { name: "Choose again", exact: true }).click();
    const library = page.getByRole("dialog", { name: "Add to canvas" });
    await library.getByRole("textbox", { name: "Search library", exact: true }).fill("demo");
    await library.getByRole("button", { name: /^(?:Add|Open) .+, app, demo/ }).click();
    await expect(notes).toHaveAttribute("data-cv-kind", "app");
    await expect(notice).toContainText("Changed the widget to ");
    await expect(notice.getByRole("button", { name: "Undo" })).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-cutover-home @canvas-tab-actions delete and restore canvases without losing the Room or files", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "notes.md", contents: "Keep me" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const action = (name: string) => page.getByRole("menuitem", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    await page.getByTestId("chats-lane-composer").fill("Bring this back");
    await createCanvas(page);
    await expect(page.locator("[data-current-canvas]")).toHaveAccessibleName("Canvas 2");
    await button("Canvas").click({ button: "right" });
    await expect(action("Delete canvas")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("canvas-tab-menu.png") });
    await action("Pin").click();
    await expect(page.locator(".cv-tabs button").first()).toHaveText("Canvas");
    await button("Canvas").press("Shift+F10");
    await expect(action("Unpin")).toBeFocused();
    await action("Rename").click();
    await page.getByLabel("Canvas name").fill("Fair");
    await button("Save").click();
    await expect(page.locator("[data-current-canvas]")).toHaveAccessibleName("Canvas 2");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await button("Fair").click({ button: "right" });
    await action("Delete canvas").click();
    await expect(page.getByTestId("workspace-shell-notice")).toContainText(
      "Moved “Fair” to Deleted",
    );
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator(".cv-tabs")).toContainText("Fair");
    await button("Fair").click({ button: "right" });
    await action("Settle canvas").click();
    await expect(page.locator("[data-current-canvas]")).toHaveAccessibleName("Canvas 2");
    await button("Workspace menu").click();
    await action("Settled canvases").click();
    await button("Delete Fair").click();
    await expect(page.getByTestId("workspace-shell-notice")).toContainText(
      "Moved “Fair” to Deleted",
    );
    await expect(page.locator("[data-current-canvas]")).toHaveAccessibleName("Canvas 2");
    await button("Workspace menu").click();
    await action("Deleted canvases").click();
    await expect(button("Restore Fair")).toBeVisible();
    await page.keyboard.press("Escape");
    await button("Workspace menu").click();
    await action("Delete canvas").click();
    await expect(button("Deleted canvases")).toBeVisible();
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator("[data-current-canvas]")).toHaveAccessibleName("Canvas 2");
    await button("Workspace menu").click();
    await action("Delete canvas").click();
    await expect(button("Deleted canvases")).toBeVisible();
    await desktop.close();
    desktop = await launchDesktopApp({ workspace });
    const reopened = desktop.page;
    await reopened.getByRole("button", { name: "Deleted canvases" }).click();
    await expect(reopened.getByRole("button", { name: "Restore Fair" })).toBeVisible();
    await reopened.screenshot({ path: test.info().outputPath("canvas-deleted.png") });
    await reopened.getByRole("button", { name: "Restore Fair" }).click();
    await expect(reopened.locator(".cv-tabs [aria-current=page]")).toHaveText("Fair");
    await expect(reopened.getByTestId("chats-lane-composer")).toHaveValue("Bring this back");
    await expect(reopened.locator(".cv-tabs button")).toHaveCount(1);
    expect(await readFile(join(workspace.rootPath, "notes.md"), "utf8")).toBe("Keep me");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-cutover @canvas-cutover-home existing home with zero canvases opens files outside canvas folders, survives restart, and restores with Undo", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/legacy.md", contents: "# Legacy note\n\nOriginal paragraph.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;

    // Fresh profile with no preview flag renders CanvasFirstRun with share & join entry points.
    await expect(
      page.getByRole("button", { name: "Open an existing folder", exact: true }),
    ).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("first-run-open-share")).toBeVisible();
    await expect(page.getByTestId("first-run-join-synced")).toBeVisible();

    await openWorkspaceFromFirstRun(page, temp);

    // Zero canvases: the home exposes Browse files without forcing a new canvas.
    const browseFiles = page.getByRole("button", { name: "Browse files", exact: true });
    await expect(browseFiles).toBeVisible({ timeout: 15_000 });
    await browseFiles.click();
    const modal = page.getByTestId("canvas-home-files-modal");
    await expect(modal).toBeVisible();
    await modal.locator('[data-testid="home-file-row"][data-path="notes/legacy.md"]').click();

    const fileModal = page.getByTestId("canvas-file-modal");
    await expect(fileModal).toBeVisible();
    const editor = fileModal.getByTestId("markdown-editor");
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await expect(fileModal.getByTestId("markdown-edit-toggle")).toHaveCount(0, { timeout: 15_000 });
    await editor.getByText("Original paragraph.").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(" Updated in canvas.");
    await expect
      .poll(() => readFile(join(temp.rootPath, "notes/legacy.md"), "utf8").catch(() => ""), {
        timeout: 20_000,
      })
      .toContain("Original paragraph. Updated in canvas.");
    await closeHomeFile(page);

    // Restart on the existing profile: opens directly into the home and retains the edit.
    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp });
    const reopened = desktop.page;
    await openWorkspaceFromFirstRun(reopened, temp);
    const reopenedModal = await openHomeFile(reopened, "notes/legacy.md");
    await expect(reopenedModal.getByTestId("markdown-editor")).toContainText(
      "Original paragraph. Updated in canvas.",
      { timeout: 15_000 },
    );
    await closeHomeFile(reopened);

    // Open the edit in History, restore it, then undo the restore.
    const historyModal = await openHomeHistory(reopened);
    const changeRow = historyModal
      .getByRole("button", { name: "Open diff for notes/legacy.md" })
      .first();
    await expect(changeRow).toBeVisible({ timeout: 20_000 });
    await changeRow.click();
    const restoreButton = historyModal.getByRole("button", {
      name: "Restore earlier state",
      exact: true,
    });
    await expect(restoreButton).toBeVisible({ timeout: 15_000 });
    await restoreButton.click();
    await expect
      .poll(
        async () => {
          const text = await readFile(join(temp.rootPath, "notes/legacy.md"), "utf8");
          return text.includes("Original paragraph.") && !text.includes("Updated in canvas.");
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // Ordinary keystrokes (like Tab) must NOT undo a History restore.
    const undoButton = historyModal.getByRole("button", { name: "Undo restore", exact: true });
    await expect(undoButton).toBeVisible({ timeout: 15_000 });
    await reopened.keyboard.press("Tab");
    await expect(undoButton).toBeVisible();
    const afterTab = await readFile(join(temp.rootPath, "notes/legacy.md"), "utf8");
    expect(afterTab).toContain("Original paragraph.");
    expect(afterTab).not.toContain("Updated in canvas.");

    await undoButton.click();
    await expect
      .poll(() => readFile(join(temp.rootPath, "notes/legacy.md"), "utf8"), {
        timeout: 20_000,
      })
      .toContain("Updated in canvas.");

    await historyModal.getByRole("button", { name: "Close", exact: true }).click();
    await expect(historyModal).toHaveCount(0);
    await closeSettingsIfOpen(reopened);

    // Create a canvas and verify Notices bell in the top toolbar never covers the floating Add button.
    await reopened.getByRole("button", { name: "New canvas", exact: true }).click();
    const addButton = reopened.getByRole("button", { name: "Add", exact: true });
    const nameInput = reopened.getByLabel("Canvas name");
    const created = await Promise.race([
      nameInput.waitFor({ state: "visible", timeout: 15_000 }).then(() => "dialog" as const),
      addButton.waitFor({ state: "visible", timeout: 15_000 }).then(() => "canvas" as const),
    ]);
    if (created === "dialog") {
      await nameInput.fill("Main");
      await reopened.getByRole("button", { name: "Create", exact: true }).click();
    }
    await expect(addButton).toBeVisible({ timeout: 15_000 });
    const independent = await openHomeFile(reopened, "notes/legacy.md");
    await expect(independent.getByTestId("markdown-editor")).toContainText("Updated in canvas.");
    await closeHomeFile(reopened);
    await expect(reopened.locator('[data-cv-kind="file"]')).toHaveCount(0);

    await reopened.getByRole("button", { name: "History", exact: true }).click();
    const scoped = reopened.getByRole("region", { name: "Canvas changes" });
    await expect(scoped).toContainText(/Layout saved|No saved changes yet/);
    await expect(scoped).not.toContainText("legacy.md");
    await reopened.getByRole("button", { name: "All changes" }).click();
    await expect(changeRow).toBeVisible();
    await historyModal.getByRole("button", { name: "This canvas" }).click();
    await expect(scoped).toBeVisible();
    await expect(changeRow).toHaveCount(0);
    await reopened.keyboard.press("Escape");
    await expect(scoped).toHaveCount(0);

    await addButton.click();
    await reopened.getByLabel("Search library").fill("notes/legacy.md");
    await reopened
      .getByRole("button", { name: /^Add legacy\.md, file/u })
      .first()
      .click();
    const fileCard = reopened.locator('[data-cv-kind="file"]').first();
    await expect(fileCard).toBeVisible({ timeout: 15_000 });

    // Removing a card triggers the Notices bell; it must sit in the top toolbar and never cover Add.
    await fileCard.getByRole("button", { name: "Widget settings" }).click();
    await reopened.getByRole("menuitem", { name: "Remove from canvas" }).click();
    const noticesBell = reopened.getByTestId("workspace-notices");
    await expect(noticesBell).toBeVisible({ timeout: 15_000 });
    const bellBox = await noticesBell.boundingBox();
    const addBox = await addButton.boundingBox();
    expect(bellBox).not.toBeNull();
    expect(addBox).not.toBeNull();
    expect(bellBox!.y + bellBox!.height).toBeLessThan(addBox!.y - 100);
    await addButton.click();
    await expect(reopened.getByLabel("Search library")).toBeVisible({ timeout: 10_000 });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@canvas-cutover @canvas-cutover-shares received View and Edit shares open in isolated SharedWorkspaceView and mounted shares offer Open to edit", async () => {
  test.setTimeout(240_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  const mountHomeTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  let mounter: LaunchedDesktopApp | null = null;
  const OWNER = "e2e-cutover-owner";
  const RECIPIENT = "e2e-cutover-recipient";
  const OWNER_WS = "cutover-share-owner";
  try {
    await seedWorkspaceManifest(ownerTemp, OWNER_WS);
    await writeWorkspaceFiles(ownerTemp, [
      { path: "notes/shared.md", contents: "# Shared note\n\nOwner draft.\n" },
      { path: "notes/plan.txt", contents: "Initial plan line.\n" },
      { path: "notes/supplies.txt", contents: "Paper\n" },
      {
        path: "tasks/collection.yaml",
        contents:
          "name: Tasks\nfields:\n  Name:\n    type: text\n  Status:\n    type: select\n    options:\n      - Todo\n      - Doing\nviews:\n  - name: Board\n    kind: board\n    groupBy: Status\n",
      },
      { path: "tasks/Kickoff.md", contents: "---\nName: Kickoff\nStatus: Todo\n---\n# Kickoff\n" },
    ]);
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({
      baseUrl: relay.baseUrl,
      token: `test:${OWNER}`,
      workspaceId: OWNER_WS,
    });
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: OWNER_WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(ownerTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${OWNER}@dohc.test`,
      userId: OWNER,
      token: `test:${OWNER}`,
    });

    owner = await launchDesktopApp({ workspace: ownerTemp });
    await openWorkspaceFromFirstRun(owner.page, ownerTemp);
    await expect
      .poll(
        () =>
          owner!.page.evaluate(async (workspaceId) => {
            const status = await (
              window as unknown as { dohcDesktop: Bridge }
            ).dohcDesktop.getSyncStatus({ workspaceId });
            return status.state === "synced" && status.lastSyncedAtMs != null;
          }, OWNER_WS),
        { timeout: 60_000 },
      )
      .toBe(true);

    const viewLink = await owner.page.evaluate(
      async ({ workspaceId, recipientEmail }) =>
        (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.createRelayShare({
          workspaceId,
          recipientEmail,
          paths: ["notes/shared.md"],
          access: "view",
        }),
      { workspaceId: OWNER_WS, recipientEmail: `${RECIPIENT}@dohc.test` },
    );
    const editLink = await owner.page.evaluate(
      async ({ workspaceId, recipientEmail }) =>
        (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.createRelayShare({
          workspaceId,
          recipientEmail,
          paths: ["notes/shared.md", "notes/plan.txt", "notes/supplies.txt", "tasks"],
          access: "edit",
        }),
      { workspaceId: OWNER_WS, recipientEmail: `${RECIPIENT}@dohc.test` },
    );

    // Recipient opens View share -> isolated SharedWorkspaceView, never CanvasShell.
    await seedCloudCredentials(recipientTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    const viewPage = recipient.page;
    await viewPage.getByTestId("first-run-open-share").click();
    await expect(viewPage.getByTestId("open-shared-view")).toBeVisible();
    await viewPage.getByTestId("open-share-code").fill(viewLink.shareCode);
    await expect(viewPage.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await viewPage.getByTestId("open-share-start").click();

    const sharedView = viewPage.getByTestId("shared-workspace-view");
    await expect(sharedView).toBeVisible({ timeout: 60_000 });
    await expect(sharedView).toHaveAttribute("data-ready", "true", { timeout: 60_000 });
    await expect(viewPage.locator(".cv-shell")).toHaveCount(0);
    await expect(viewPage.getByTestId("shared-view-banner")).toHaveAttribute("data-access", "view");
    await expect(viewPage.getByTestId("shared-view-send-changes")).toHaveCount(0);
    await viewPage
      .getByRole("navigation", { name: "Shared files" })
      .getByRole("button", { name: "notes/shared.md", exact: true })
      .click();
    await expect(viewPage.getByText("Owner draft.")).toBeVisible({ timeout: 15_000 });
    await recipient.close();
    recipient = null;

    // Recipient opens Edit share via first-run UI -> isolated SharedWorkspaceView, survives reopen with pending edit.
    const editTemp = await createTempWorkspace();
    let editDesktop: LaunchedDesktopApp | null = null;
    try {
      await seedCloudCredentials(editTemp, {
        serverUrl: relay.baseUrl,
        relayUrl: relay.baseUrl,
        email: `${RECIPIENT}@dohc.test`,
        userId: RECIPIENT,
        token: `test:${RECIPIENT}`,
      });
      editDesktop = await launchDesktopApp({ workspace: editTemp });
      const editPage = editDesktop.page;
      await editPage.getByTestId("first-run-open-share").click();
      await expect(editPage.getByTestId("open-shared-view")).toBeVisible();
      await editPage.getByTestId("open-share-code").fill(editLink.shareCode);
      await expect(editPage.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
      await editPage.getByTestId("open-share-start").click();

      await expect(editPage.getByTestId("shared-workspace-view")).toHaveAttribute(
        "data-ready",
        "true",
        { timeout: 60_000 },
      );
      await expect(editPage.locator(".cv-shell")).toHaveCount(0);
      await expect(editPage.getByTestId("shared-view-banner")).toHaveAttribute(
        "data-access",
        "edit",
      );
      await expect(editPage.getByTestId("shared-view-send-changes")).toBeVisible();
      const editShareRoot = await editPage.evaluate(async () => {
        const listed = await (
          window as unknown as { dohcDesktop: Bridge }
        ).dohcDesktop.getWorkspaceRegistry();
        return listed.workspaces.find((ws) => ws.shareView)?.rootPath ?? "";
      });
      expect(editShareRoot).toBeTruthy();
      await editPage
        .getByRole("navigation", { name: "Shared files" })
        .getByRole("button", { name: "notes/supplies.txt", exact: true })
        .click();
      await editPage.getByRole("textbox").first().click();
      await editPage.keyboard.type("Blue ");
      await editPage.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
      await expect
        .poll(() => readFile(join(editShareRoot, "notes/supplies.txt"), "utf8"))
        .toContain("Blue ");
      await editPage
        .getByRole("navigation", { name: "Shared files" })
        .getByRole("button", { name: "notes/plan.txt", exact: true })
        .click();
      const textEditor = editPage.getByRole("textbox").first();
      await expect(textEditor).toBeVisible({ timeout: 15_000 });
      await textEditor.click();
      await editPage.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
      await editPage.keyboard.type(" Recipient edit.");
      await editPage.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
      await expect
        .poll(() => readFile(join(editShareRoot, "notes/plan.txt"), "utf8").catch(() => ""), {
          timeout: 20_000,
        })
        .toContain("Recipient edit.");

      // Reopen Edit share: still isolated SharedWorkspaceView and keeps pending edit.
      await editDesktop.close();
      editDesktop = await launchDesktopApp({ workspace: editTemp });
      const reopenedEdit = editDesktop.page;
      await expect(reopenedEdit.getByTestId("shared-workspace-view")).toHaveAttribute(
        "data-ready",
        "true",
        { timeout: 60_000 },
      );
      await expect(reopenedEdit.locator(".cv-shell")).toHaveCount(0);
      await reopenedEdit
        .getByRole("navigation", { name: "Shared files" })
        .getByRole("button", { name: "notes/plan.txt", exact: true })
        .click();
      await expect(reopenedEdit.getByText("Recipient edit.")).toBeVisible({
        timeout: 15_000,
      });
      const reopenedText = reopenedEdit.getByRole("textbox").first();
      await reopenedText.click();
      await reopenedEdit.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
      await reopenedEdit.keyboard.type(" Last detail.");
      await reopenedEdit.getByRole("button", { name: "Send changes", exact: true }).click();
      await expect
        .poll(() => readFile(join(editShareRoot, "notes/plan.txt"), "utf8"))
        .toContain("Last detail.");
      await expect(reopenedEdit.getByText(/Sent 2 changes to /iu).first()).toBeVisible({
        timeout: 20_000,
      });
      await expect(reopenedEdit.getByTestId("shared-view-banner")).toContainText(
        "waiting for review",
      );
      await expect
        .poll(
          () =>
            owner!.page.evaluate(async (workspaceId) => {
              const api = (window as unknown as { dohcDesktop: Bridge }).dohcDesktop;
              const listed = await api.listShareProposals({ workspaceId });
              const proposal = listed.proposals[0];
              if (!proposal) return null;
              const request = { workspaceId, proposalId: proposal.proposalId };
              const { files } = await api.readShareProposalChanges(request);
              const plan = files.find((file) => file.path === "notes/plan.txt");
              if (!plan) return null;
              return (await api.readShareProposalFileContent({ ...request, opIndex: plan.opIndex }))
                .incomingText;
            }, OWNER_WS),
          { timeout: 30_000 },
        )
        .toContain("Recipient edit. Last detail.");
      const banner = reopenedEdit.getByTestId("shared-view-banner");
      await banner.screenshot({ path: test.info().outputPath("proposal-awaiting-review.png") });
      await editDesktop.close();
      editDesktop = null;
      const answer = await owner.page.evaluate(async (workspaceId) => {
        const api = (window as unknown as { dohcDesktop: Bridge }).dohcDesktop;
        const { proposals } = await api.listShareProposals({ workspaceId });
        if (proposals.length !== 1) throw Error("Expected one proposal after one Send");
        const request = { workspaceId, proposalId: proposals[0]!.proposalId };
        const { files } = await api.readShareProposalChanges(request);
        const plan = files.find((file) => file.path === "notes/plan.txt");
        if (!plan) throw Error("Missing plan");
        const first = await api.settleShareProposal({
          ...request,
          decision: "accept",
          opIndices: [plan.opIndex],
        });
        if (first.state !== "open") throw Error("Expected supplies to remain open");
        return api.settleShareProposal({ ...request, decision: "decline" });
      }, OWNER_WS);
      expect(answer.state).toBe("declined");
      editDesktop = await launchDesktopApp({ workspace: editTemp });
      const declined = editDesktop.page.getByTestId("shared-view-banner");
      await expect(declined).toContainText(
        /Latest proposal .*1 of 2 files accepted, the rest declined/,
        { timeout: 60_000 },
      );
      await declined.screenshot({ path: test.info().outputPath("proposal-declined.png") });
    } finally {
      await cleanupDesktopWorkspace(editDesktop, editTemp);
    }

    // Mounted share in a private home: opens through Files and exposes Open to edit.
    await seedCloudCredentials(mountHomeTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    mounter = await launchDesktopApp({ workspace: mountHomeTemp });
    const mountWs = await openWorkspaceFromFirstRun(mounter.page, mountHomeTemp);
    // This signed-in home has no sync yet. The setup link stays in Settings.
    await openCanvasSyncSettings(mounter.page);
    await mounter.page.getByRole("tab", { name: "Sharing", exact: true }).click();
    await mounter.page
      .getByTestId("sharing-granted")
      .getByRole("button", { name: "Sync and sharing" })
      .click();
    await expect(mounter.page.getByRole("dialog")).toHaveCount(1);
    await expect(mounter.page.getByRole("tab", { name: "Sync", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await closeCanvasSyncSettings(mounter.page);
    const mounted = await mounter.page.evaluate(
      async ({ workspaceId, shareCode }) =>
        (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.mountShare({
          workspaceId,
          shareCode,
        }),
      { workspaceId: mountWs.workspaceId, shareCode: editLink.shareCode },
    );
    await mounter.close();
    mounter = await launchDesktopApp({ workspace: mountHomeTemp });
    await openWorkspaceFromFirstRun(mounter.page, mountHomeTemp);
    const mountedCollection = `shared-with-me/${mounted.mount.label}/tasks/collection.yaml`;
    const fileModal = await openHomeFile(mounter.page, mountedCollection);
    await expect(fileModal.getByText("Kickoff")).toBeVisible({ timeout: 20_000 });
    await expect(fileModal.getByTestId("collection-new-record")).toHaveCount(0);
    await expect(mounter.page.getByText(/could not read this Collection's buttons/iu)).toHaveCount(
      0,
    );
    const openToEdit = fileModal.getByRole("button", { name: "Open to edit", exact: true });
    await expect(openToEdit).toBeVisible({ timeout: 15_000 });
    await openToEdit.click();
    await expect(mounter.page.getByTestId("open-shared-view")).toBeVisible({ timeout: 15_000 });
    await expect(mounter.page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await mounter.page.getByTestId("open-share-start").click();
    await expect(mounter.page.getByTestId("shared-workspace-view")).toHaveAttribute(
      "data-ready",
      "true",
      { timeout: 60_000 },
    );
    await expect(mounter.page.locator(".cv-shell")).toHaveCount(0);
    // Edit share renders the document Collection view directly and allows creating a record.
    await expect(mounter.page.getByTestId("collection-page").getByText("Kickoff")).toBeVisible({
      timeout: 20_000,
    });
    const shareNewRecord = mounter.page.getByTestId("collection-new-record");
    await expect(shareNewRecord).toBeVisible({ timeout: 15_000 });
    await shareNewRecord.click();
    await expect(mounter.page.getByTestId("collection-record-panel")).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(mounter, mountHomeTemp);
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});

test("@canvas-cutover-home an outside agent places an existing Markdown page once and it reopens", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "Lantern/Volunteer brief.md";
    const contents = "# Check-in\n\nKit, one spot open.\n";
    await writeWorkspaceFiles(workspace, [{ path, contents }]);
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
    await createCanvas(desktop.page);
    await waitForCliEndpoint(workspace.homeDir);
    const cli = async <V extends keyof CliResultByVerb>(
      ...args: string[]
    ): Promise<CliResultByVerb[V]> =>
      JSON.parse((await runDohcCli(workspace, ["--json", ...args])).stdout);
    const { reference } = await cli<"link">("chat", "link", "--path", path);
    const place = () => cli<"canvasPlace">("canvas", "place", "--", reference);
    const placed = await place();
    expect(placed.status).toBe("placed");
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText("Kit, one spot open.");
    expect(await place()).toMatchObject({ status: "already-present", widgetId: placed.widgetId });
    expect((await cli<"linksWork">("links", "work", "--", reference)).links[0]).toMatchObject({
      open: null,
      label: "",
    });
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText("Kit, one spot open.");
    expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-cutover @canvas-cutover-shares a received Edit share is read-only while another account is signed in and keeps its unsent edit for its own", async () => {
  test.setTimeout(240_000);
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let signingIn = "";
  // The relay, with a sign-in that approves at once, so the account can change in an open window.
  const server = await startServerProxy(undefined, {
    answer(_method, path) {
      const answers: Record<string, unknown> = {
        "/.well-known/dohc-server": {
          version: 1,
          authUrl: server.origin,
          relayUrl: server.origin,
          shareUrl: server.origin,
        },
        "/api/auth/device/code": {
          device_code: "device",
          user_code: "CODE",
          verification_uri: `${server.origin}/device`,
        },
        "/api/auth/device/token": { access_token: `test:${signingIn}` },
        "/api/auth/get-session": { user: { id: signingIn, email: `${signingIn}@dohc.test` } },
      };
      return path in answers ? { status: 200, body: answers[path] } : undefined;
    },
  });
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  const OWNER = "e2e-lockout-owner";
  const RECIPIENT = "e2e-lockout-recipient";
  const OTHER = "e2e-lockout-other";
  const OWNER_WS = "cutover-lockout-owner";
  try {
    await seedWorkspaceManifest(ownerTemp, OWNER_WS);
    await writeWorkspaceFiles(ownerTemp, [
      { path: "notes/team.txt", contents: "Team baseline.\n" },
    ]);
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    server.routeRelayTo(relay.baseUrl);
    await claimRelayWorkspace({
      baseUrl: relay.baseUrl,
      token: `test:${OWNER}`,
      workspaceId: OWNER_WS,
    });
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: OWNER_WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: server.origin, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(ownerTemp, {
      serverUrl: server.origin,
      relayUrl: server.origin,
      email: `${OWNER}@dohc.test`,
      userId: OWNER,
      token: `test:${OWNER}`,
    });

    owner = await launchDesktopApp({ workspace: ownerTemp });
    await openWorkspaceFromFirstRun(owner.page, ownerTemp);
    await expect
      .poll(
        () =>
          owner!.page.evaluate(async (workspaceId) => {
            const status = await (
              window as unknown as { dohcDesktop: Bridge }
            ).dohcDesktop.getSyncStatus({ workspaceId });
            return status.state === "synced" && status.lastSyncedAtMs != null;
          }, OWNER_WS),
        { timeout: 60_000 },
      )
      .toBe(true);

    const { shareCode } = await owner.page.evaluate(
      async ({ workspaceId, recipientEmail }) =>
        (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.createRelayShare({
          workspaceId,
          recipientEmail,
          paths: ["notes/team.txt"],
          access: "edit",
        }),
      { workspaceId: OWNER_WS, recipientEmail: `${RECIPIENT}@dohc.test` },
    );

    // The recipient opens the share through the first-run Open share flow.
    await seedCloudCredentials(recipientTemp, {
      serverUrl: server.origin,
      relayUrl: server.origin,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    await recipient.page.getByTestId("first-run-open-share").click();
    await recipient.page.getByTestId("open-share-code").fill(shareCode);
    await expect(recipient.page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await recipient.page.getByTestId("open-share-start").click();

    await expect(recipient.page.getByTestId("shared-workspace-view")).toHaveAttribute(
      "data-ready",
      "true",
      { timeout: 60_000 },
    );
    await expect(recipient.page.locator(".cv-shell")).toHaveCount(0);
    await expect(recipient.page.getByTestId("shared-view-banner")).toHaveAttribute(
      "data-access",
      "edit",
      { timeout: 20_000 },
    );
    let page = recipient.page;
    const banner = () => page.getByTestId("shared-view-banner");
    const editor = () => page.getByRole("textbox").first();
    const openTeam = () =>
      page
        .getByRole("navigation", { name: "Shared files" })
        .getByRole("button", { name: "notes/team.txt", exact: true })
        .click();
    await openTeam();
    await expect(editor()).toBeEditable({ timeout: 15_000 });
    const copy = await page.evaluate(async () => {
      const { dohcDesktop } = window as unknown as { dohcDesktop: Bridge };
      const listed = await dohcDesktop.getWorkspaceRegistry();
      return listed.workspaces.find((workspace) => workspace.shareView)!;
    });
    const localText = () => readFile(join(copy.rootPath, "notes/team.txt"), "utf8");
    const type = async (text: string) => {
      await editor().click();
      await page.keyboard.type(text);
      await page.keyboard.press("ControlOrMeta+s");
      await expect.poll(localText, { timeout: 20_000 }).toContain(text);
    };
    const signIn = async (userId: string) => {
      signingIn = userId;
      await page.evaluate(async (serverUrl) => {
        const { dohcDesktop } = window as unknown as { dohcDesktop: DohcDesktopBridge };
        const { attempt } = await dohcDesktop.cloudLoginStart({ serverUrl });
        const { status } = await dohcDesktop.cloudLoginPoll({ attempt });
        if (status !== "complete") throw new Error(`The sign-in is ${status}.`);
      }, server.origin);
    };
    const proposals = async () =>
      (
        await owner!.page.evaluate(
          (workspaceId) =>
            (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.listShareProposals({
              workspaceId,
            }),
          OWNER_WS,
        )
      ).proposals;
    // The window offers no change and says why, and main refuses one asked for anyway.
    const expectReadOnly = async () => {
      await expect(banner()).toContainText(
        `This computer is signed in as ${OTHER}@dohc.test, not the account the owner invited. This copy is read-only until that account signs in.`,
        { timeout: 30_000 },
      );
      await expect(page.getByTestId("shared-view-send-changes")).toHaveCount(0);
      await expect(page.getByText("Unsent edit.")).toBeVisible();
      await expect(page.locator('[contenteditable="true"], textarea:not([readonly])')).toHaveCount(
        0,
      );
      const refusals = await page.evaluate(async (workspaceId) => {
        const { dohcDesktop } = window as unknown as { dohcDesktop: DohcDesktopBridge };
        const answer = (work: Promise<unknown>) =>
          work.then(JSON.stringify, (error: Error) => error.message);
        return [
          await answer(
            dohcDesktop.createWorkspaceFile({
              workspaceId,
              relativePath: "notes/new.txt",
              initialText: "New",
            }),
          ),
          await answer(dohcDesktop.submitShareChanges({ workspaceId })),
        ];
      }, copy.workspaceId);
      for (const refusal of refusals)
        expect(refusal).toContain("a different account than the one the owner invited");
      expect(await localText()).toBe(unsent);
      expect(await proposals()).toEqual([]);
    };
    await type("Unsent edit. ");
    const unsent = await localText();

    // Another account signs in while the window is open.
    await signIn(OTHER);
    await expectReadOnly();
    await page.screenshot({ path: test.info().outputPath("another-account.png") });

    // The copy opens the same way under that account after a restart, and a
    // refresh is refused rather than sent as that account.
    await recipient.close();
    recipient = null;
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    page = recipient.page;
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    await openTeam();
    await expectReadOnly();
    expect(
      await page.evaluate(
        (workspaceId) =>
          (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.refreshSharedView({
            workspaceId,
            trigger: "manual",
          }),
        copy.workspaceId,
      ),
    ).toMatchObject({
      ok: false,
      errorKind: "unauthorized",
      errorMessage: "Sign in to the account that received this share.",
    });

    // Its own account returns: editing works again, and the earlier edit is sent as that account.
    await signIn(RECIPIENT);
    await expect(banner()).not.toContainText("read-only", { timeout: 30_000 });
    await expect(editor()).toBeEditable({ timeout: 15_000 });
    await type("Back again. ");
    await page.getByTestId("shared-view-send-changes").click();
    await expect.poll(async () => (await proposals()).length, { timeout: 30_000 }).toBe(1);
    const [proposal] = await proposals();
    expect(proposal).toMatchObject({ proposedByEmail: `${RECIPIENT}@dohc.test`, ops: 1 });
    const sent = JSON.stringify(
      await owner.page.evaluate(
        (input) =>
          (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.readShareProposalFileContent(
            input,
          ),
        { workspaceId: OWNER_WS, proposalId: proposal!.proposalId, opIndex: 0 },
      ),
    );
    for (const text of ["Team baseline.", "Unsent edit.", "Back again."])
      expect(sent).toContain(text);
  } finally {
    await server.close();
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
});

test("@canvas-cutover @canvas-cutover-shares asks before pasting into an open canvas that has just been shared", async () => {
  test.setTimeout(300_000);
  const temp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let desktop: LaunchedDesktopApp | null = null;
  const OWNER = "e2e-synced-save-owner";
  const WS = "synced-save-owner";
  try {
    await seedWorkspaceManifest(temp, WS);
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: WS });
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId: WS,
        rootPath: temp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${OWNER}@dohc.test`,
      userId: OWNER,
      token: `test:${OWNER}`,
    });
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await expect
      .poll(
        () =>
          page.evaluate(async (workspaceId) => {
            const status = await (
              window as unknown as { dohcDesktop: Bridge }
            ).dohcDesktop.getSyncStatus({ workspaceId });
            return status.state === "synced" && status.lastSyncedAtMs != null;
          }, WS),
        { timeout: 60_000 },
      )
      .toBe(true);
    const title = await createCanvas(page);
    const canvas = page.locator("[data-current-canvas]");
    const paste = () =>
      canvas.locator(".cv-stage").evaluate((stage) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "Label $a_b$");
        stage.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      });
    await paste();
    await expect(page.getByTestId("markdown-editor")).toContainText("Label $a_b$");

    // Sharing the open canvas changes who can see a paste without changing the layout.
    const folder = "canvas-" + (await canvas.getAttribute("data-current-canvas"));
    await waitForCliEndpoint(temp.homeDir);
    await runDohcCli(temp, [
      "--json",
      "share",
      "canvas",
      title,
      "--to",
      "e2e-synced-reader@dohc.test",
    ]);
    await expect
      .poll(() =>
        page.evaluate(
          async ({ workspaceId, folder }) => {
            const { channels } = await (
              window as unknown as { dohcDesktop: Bridge }
            ).dohcDesktop.listChatChannels({
              workspaceId,
              localOnly: true,
              omitFileThreads: true,
            });
            return channels.find((channel) => channel.folderPath === folder)?.fileLinks?.kind;
          },
          { workspaceId: WS, folder },
        ),
      )
      .toBe("shared");
    await paste();
    const confirm = page.getByRole("dialog", { name: /Paste into/ });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("markdown-editor")).toHaveCount(1);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
