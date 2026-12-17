import { activityPin, desktopPins } from "../../src/testPins";
import { expect, type Locator, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { normalizeAbsolutePath } from "@dohc/workspace-core";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../src/workspaces/workspaceSettings";
import { canonicalWorkspaceRoot } from "../../src/workspaces/createWorkspaceFolder";
import { createTestScratch, removeTestScratch } from "../../src/workspaces/testTemp";
import { waitForPaintedFrames } from "./desktopApp";

export interface TempWorkspace {
  baseDir: string;
  homeDir: string;
  rootPath: string;
  cleanup(): Promise<void>;
}

export interface CloseableDesktop {
  close(): Promise<void>;
}

export interface WorkspaceFileWrite {
  path: string;
  contents: string | Uint8Array;
}

export interface WorkspaceSummary {
  workspaceId: string;
  rootPath: string;
  kind: "personal" | "shared" | "cloud-only";
  mode: "local-first" | "cloud-first-local-copy" | "cloud-only";
}

export async function createTempWorkspace(): Promise<TempWorkspace> {
  const baseDir = await createTestScratch("dohc-desktop-e2e-");
  const homeDir = join(baseDir, "home");
  const rootPath = join(baseDir, "workspace");
  await mkdir(homeDir, { recursive: true });
  await mkdir(rootPath, { recursive: true });
  return {
    baseDir,
    homeDir,
    rootPath,
    cleanup: () => removeTestScratch(baseDir),
  };
}

export async function cleanupDesktopWorkspace(
  desktop: CloseableDesktop | null | undefined,
  workspace: Pick<TempWorkspace, "cleanup">,
): Promise<void> {
  try {
    if (desktop) await desktop.close();
  } catch (error) {
    console.error("[desktop-e2e] desktop close failed:", error);
  }
  try {
    await workspace.cleanup();
  } catch (error) {
    console.error("[desktop-e2e] workspace cleanup failed:", error);
  }
}

/**
 * Validates workspace-relative test paths before writing fixture files.
 * Both raw and decoded forms are checked so encoded traversal cannot bypass the
 * guard. This rejects absolute paths, parent/current directory references,
 * empty segments, null bytes, and backslashes before a test can escape the
 * temporary workspace root.
 */
function assertSafeRelativePath(path: string): void {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error(`Unsafe workspace-relative test path: ${path}`);
  }
  if (
    !path ||
    isAbsolute(path) ||
    isAbsolute(decoded) ||
    path.includes("\0") ||
    path.includes("\\") ||
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    path.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
    decoded.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`Unsafe workspace-relative test path: ${path}`);
  }
}

// Seeds .dohc/local/settings.local.json before launch so a spec can set
// per-workspace settings without driving the settings UI. Built FROM
// DEFAULT_WORKSPACE_SETTINGS (the strict schema's canonical default) so the
// seed can never drift from the shape the app parses.
export async function seedWorkspaceSettings(
  workspace: Pick<TempWorkspace, "rootPath">,
  overrides: {
    files?: Partial<(typeof DEFAULT_WORKSPACE_SETTINGS)["files"]>;
  } = {},
): Promise<void> {
  const settings = {
    ...DEFAULT_WORKSPACE_SETTINGS,
    files: {
      ...DEFAULT_WORKSPACE_SETTINGS.files,
      ...overrides.files,
    },
  };
  // The engine's first open takes this folder and makes it private.
  const dir = join(workspace.rootPath, ".dohc", "local");
  await mkdir(dir, { recursive: true });
  // dohc reads a settings file only if no other user can write it.
  await writeFile(join(dir, "settings.local.json"), `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
  });
}

// Seeds.dohc/manifest.json with a known workspace id before launch so a
// spec can pre-populate per-workspace state (engine.db moments, chats) that
// the app will adopt — createWorkspaceFolder preserves an existing manifest's
// identity.
// One shape for every seeded workspace: seedWorkspaceManifest and
// seedWorkspaceRegistry must agree on kind/mode or the app would see a
// manifest/registry mismatch.
const SEEDED_WORKSPACE_SHAPE = { kind: "personal", mode: "local-first" } as const;

export async function seedWorkspaceManifest(
  workspace: Pick<TempWorkspace, "rootPath">,
  workspaceId: string,
): Promise<void> {
  const dir = join(workspace.rootPath, ".dohc");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "manifest.json"),
    `${JSON.stringify({ version: 1, workspaceId, ...SEEDED_WORKSPACE_SHAPE }, null, 2)}\n`,
  );
}

// A second workspace root beside the primary one (same temp sandbox, same
// hermetic DOHC_TEST_HOME).
export async function createSiblingWorkspaceDir(
  workspace: Pick<TempWorkspace, "baseDir">,
  name: string,
): Promise<{ rootPath: string }> {
  const rootPath = join(workspace.baseDir, name);
  await mkdir(rootPath, { recursive: true });
  return { rootPath };
}

// Pre-seeds the hermetic registry (dohc-workspaces.json under the test home)
// so the app launches with multiple known workspaces and the titlebar
// switcher can move between them. An entry's optional `remote` marks the
// workspace as cloud-synced (the sync specs seed it so the relay engine
// attaches at open without driving the enable-sync UI, which has its own
// coverage).
export async function seedWorkspaceRegistry(
  workspace: Pick<TempWorkspace, "homeDir">,
  entries: Array<{
    workspaceId: string;
    rootPath: string;
    remote?: {
      serverUrl: string;
      ownerUserId: string;
    };
    // Mount records as the registry stores them (`ShareMountRecord`).
    shareMounts?: ReadonlyArray<Record<string, unknown>>;
  }>,
): Promise<void> {
  await mkdir(workspace.homeDir, { recursive: true });
  await writeFile(
    join(workspace.homeDir, "dohc-workspaces.json"),
    `${JSON.stringify(
      {
        version: 1,
        workspaces: entries.map((entry) => ({
          workspaceId: entry.workspaceId,
          // The forward-slash form (matters on Windows). The app moves a
          // spelling through a link to the folder's real path when it loads.
          rootPath: normalizeAbsolutePath(entry.rootPath),
          ...SEEDED_WORKSPACE_SHAPE,
          ...(entry.remote ? { remote: entry.remote } : {}),
          ...(entry.shareMounts ? { shareMounts: entry.shareMounts } : {}),
        })),
      },
      null,
      2,
    )}\n`,
  );
}

// Seeds the desktop's cloud session file (dohc-cloud.json in the hermetic
// state dir) with a plaintext-fallback token — exactly what the credential
// store writes when no OS keychain exists — so a spec launches signed in.
// The relay's SYNC_RELAY_TEST_AUTH seam accepts `test:<user>` bearers.
export async function seedCloudCredentials(
  workspace: Pick<TempWorkspace, "homeDir">,
  input: {
    serverUrl: string;
    relayUrl: string;
    userId: string;
    email?: string;
    token?: string;
  },
): Promise<void> {
  await mkdir(workspace.homeDir, { recursive: true });
  await writeFile(
    join(workspace.homeDir, "dohc-cloud.json"),
    `${JSON.stringify(
      {
        version: 1,
        serverUrl: input.serverUrl,
        relayUrl: input.relayUrl,
        email: input.email ?? "e2e@dohc.dev",
        userId: input.userId,
        token: `plain:${input.token ?? "test:e2e-user"}`,
      },
      null,
      2,
    )}\n`,
  );
}

export async function writeWorkspaceFiles(
  workspace: Pick<TempWorkspace, "rootPath">,
  files: WorkspaceFileWrite[],
): Promise<void> {
  for (const file of files) {
    assertSafeRelativePath(file.path);
    const absolute = join(workspace.rootPath, file.path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, file.contents);
  }
}

function cssString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\a ")
    .replace(/\r/g, "\\d ")
    .replace(/\t/g, "\\9 ")
    .replace(/\f/g, "\\c ")
    .replace(/"/g, '\\"')}"`;
}

export function explorerRow(page: Page, path: string) {
  return page.locator(`[data-testid="tree-row"][data-path=${cssString(path)}]`);
}

/**
 * Opens a document Collection's record from its row, then its file in a tab.
 * Open shows the record in the panel beside its view, and the panel's Open
 * as page opens the file.
 */
export async function openRecordAsPage(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: `Open ${name}`, exact: true }).click();
  await page
    .getByTestId("collection-record-panel")
    .getByRole("button", { name: "Open as page", exact: true })
    .click();
}

/**
 * Picks the join form's folder and waits until the form holds it. The pick
 * answers over IPC after the click returns, and Join pressed before then sees
 * no folder and does nothing.
 */
export async function chooseJoinFolder(page: Page): Promise<void> {
  const chip = page.getByTestId("join-choose-folder");
  await chip.click();
  await expect(chip).toHaveAttribute("title", /.+/);
}

export async function waitForWorkspaceReady(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true");
}

export async function openWorkspaceFromFirstRun(
  page: Page,
  workspace: Pick<TempWorkspace, "rootPath">,
): Promise<WorkspaceSummary> {
  const shell = page.getByTestId("workspace-shell");
  const openFolder = page.getByRole("button", { name: "Open an existing folder", exact: true });
  let surface: "shell" | "first-run";
  try {
    surface = await Promise.race([
      shell.waitFor({ state: "attached", timeout: 20_000 }).then(() => "shell" as const),
      openFolder.waitFor({ state: "visible", timeout: 20_000 }).then(() => "first-run" as const),
    ]);
  } catch (cause) {
    throw new Error(
      `Timed out waiting for workspace shell or first-run picker: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  if (surface === "first-run") {
    await waitForPaintedFrames(page);
    await openFolder.click();
  }
  await waitForWorkspaceReady(page);
  return activeWorkspace(page, workspace.rootPath);
}

// The canvas home's Settings sheet, from the workspace menu or its button.
export async function openCanvasSettings(page: Page): Promise<Locator> {
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  if (!(await dialog.isVisible())) {
    const menu = page.getByRole("button", { name: "Workspace menu", exact: true });
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await expect(menu.or(settings)).toBeVisible();
    if (await menu.isVisible()) {
      await menu.click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    } else await settings.click();
  }
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openCanvasSyncSettings(page: Page): Promise<Locator> {
  const sheet = page.getByTestId("canvas-sync-sheet");
  if (!(await sheet.isVisible())) {
    await (await openCanvasSettings(page)).getByTestId("canvas-settings-sync").click();
  }
  await expect(sheet).toBeVisible();
  return sheet;
}

export async function closeCanvasSyncSettings(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
}

// Switches the app's theme from canvas Settings › Appearance, as a person
// does, and leaves Settings closed. "system" follows the window's color
// scheme, so only light and dark name the theme the page ends up in.
export async function setCanvasTheme(
  page: Page,
  theme: "system" | "light" | "dark",
): Promise<void> {
  const settings = await openCanvasSettings(page);
  // The buttons act once Settings has read the user's settings, which shows
  // as one of them pressed.
  await expect(
    settings.getByRole("button", { name: /^(system|light|dark)$/, pressed: true }),
  ).toHaveCount(1);
  const choice = settings.getByRole("button", { name: theme, exact: true });
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  await closeSettingsIfOpen(page);
  if (theme !== "system") await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

// --- Received shares and joined workspaces on the canvas ------------------
// The canvas home's Sync and sharing sheet, on Sharing's received lane. A
// member's own home lists the workspaces they joined here.
export async function showReceivedShares(page: Page): Promise<Locator> {
  const sheet = await openCanvasSyncSettings(page);
  await sheet.getByTestId("canvas-sharing-tab").click();
  await sheet.getByTestId("sharing-lane-received").click();
  return sheet;
}

// A received share's row in the Sharing tab, by the name it shows.
export function receivedShareRow(page: Page, name: string): Locator {
  return page
    .getByTestId("canvas-sync-sheet")
    .getByTestId("sharing-received-row")
    .filter({ hasText: name });
}

// Opens a joined workspace from the member's own canvas home, through
// Sharing's Open, and waits until the isolated shared view is ready.
export async function openReceivedMembership(page: Page, workspaceName: string): Promise<void> {
  await showReceivedShares(page);
  const received = receivedShareRow(page, workspaceName);
  await expect(received.getByTestId("sharing-row-who")).toContainText("·", { timeout: 60_000 });
  await received.locator("[data-sharing-row-focus]").hover();
  await received.getByRole("button", { name: "Share actions" }).click();
  await page.getByRole("menuitem", { name: "Open", exact: true }).click();
  await page.getByTestId("open-shared-view").getByTestId("open-share-start").click();
  await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
    timeout: 120_000,
  });
  await expectJoinedWorkspace(page, workspaceName);
}

// The shared view's banner names the joined workspace it shows.
export async function expectJoinedWorkspace(page: Page, workspaceName: string): Promise<void> {
  const banner = page.getByTestId("shared-view-banner");
  await expect(banner.getByRole("img", { name: "Joined workspace" })).toBeVisible();
  await expect(banner.getByText(workspaceName, { exact: true })).toBeVisible();
}

export async function openHomeFilesModal(page: Page): Promise<Locator> {
  const modal = page.getByTestId("canvas-home-files-modal");
  if (!(await modal.isVisible())) {
    const add = page.getByRole("button", { name: "Add", exact: true });
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await expect(add.or(settings)).toBeVisible();
    if (await add.isVisible()) {
      await add.click();
      await page.getByRole("button", { name: "Files", exact: true }).click();
      await page.getByRole("button", { name: "Open file…", exact: true }).click();
    } else {
      await settings.click();
      await page.getByRole("button", { name: "Files", exact: true }).click();
    }
  }
  await expect(modal).toBeVisible();
  return modal;
}

export async function openHomeFile(page: Page, path: string): Promise<Locator> {
  assertSafeRelativePath(path);
  const modal = await openHomeFilesModal(page);
  await modal.getByLabel("Filter files").fill(path);
  const row = modal.locator(`[data-testid="home-file-row"][data-path=${cssString(path)}]`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  const fileModal = page.getByTestId("canvas-file-modal");
  await expect(fileModal).toBeVisible();
  return fileModal;
}

export async function closeSettingsIfOpen(page: Page): Promise<void> {
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  if (await settings.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
  }
}

export async function closeHomeFile(page: Page): Promise<void> {
  const fileModal = page.getByTestId("canvas-file-modal");
  if ((await fileModal.count()) === 0) return;
  await fileModal.getByRole("button", { name: "Close", exact: true }).click();
  await expect(fileModal).toHaveCount(0);
  await closeSettingsIfOpen(page);
}

export async function createHomeNote(page: Page, title: string, body: string): Promise<string> {
  const modal = await openHomeFilesModal(page);
  await modal.getByTestId("home-new-note").click();
  await modal.getByLabel("New note name").fill(title);
  await modal.getByRole("button", { name: "Create", exact: true }).click();
  const fileModal = page.getByTestId("canvas-file-modal");
  await expect(fileModal).toBeVisible({ timeout: 15_000 });
  const editor = fileModal.getByTestId("markdown-editor");
  await expect(editor).toBeVisible({ timeout: 15_000 });
  await expect(fileModal.getByTestId("markdown-edit-toggle")).toHaveCount(0, { timeout: 15_000 });
  await editor.click();
  await page.keyboard.type(body);
  await expect(editor).toContainText(body);
  return title.endsWith(".md") ? title : `${title}.md`;
}

export async function openHomeHistory(page: Page): Promise<Locator> {
  const modal = page.getByTestId("canvas-home-history-modal");
  if (!(await modal.isVisible())) {
    const history = page.getByRole("button", { name: "History", exact: true });
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await expect(history.or(settings)).toBeVisible();
    if (await history.isVisible()) {
      await history.click();
      await page.getByRole("button", { name: "All changes", exact: true }).click();
    } else {
      await settings.click();
      await history.click();
    }
  }
  await expect(modal).toBeVisible();
  return modal;
}

// Most specs drive the file tree, so opening a workspace and
// revealExplorerPath show the sidebar's tree once the saved layout is
// restored. A spec that opens a workspace another way, such as from a share
// or sync code, calls showExplorerFiles.
export async function showExplorerFiles(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-workbench")).not.toHaveAttribute("inert");
  await openExplorerView(page);
}

export async function activeWorkspace(page: Page, rootPath: string): Promise<WorkspaceSummary> {
  // The registry stores a workspace by its real path in the app's forward-slash
  // form. Scratch roots can lead through links (macOS /tmp, Windows 8.3 names).
  const expected = canonicalWorkspaceRoot(rootPath);
  const workspace = await page.waitForFunction(async (expectedRootPath) => {
    const api = (
      window as unknown as {
        dohcDesktop?: {
          getWorkspaceRegistry(): Promise<{ workspaces: WorkspaceSummary[] }>;
        };
      }
    ).dohcDesktop;
    if (!api) return null;
    const registry = await api.getWorkspaceRegistry();
    return registry.workspaces.find((entry) => entry.rootPath === expectedRootPath) ?? null;
  }, expected);
  const value = await workspace.jsonValue();
  if (!value) throw new Error(`Workspace was not registered: ${rootPath}`);
  return value;
}

export async function waitForWorkspaceFile(
  page: Page,
  workspaceId: string,
  path: string,
): Promise<void> {
  assertSafeRelativePath(path);
  await page.waitForFunction(
    async ({ expectedPath, id }) => {
      const api = (
        window as unknown as {
          dohcDesktop?: {
            listWorkspaceFiles(payload: { workspaceId: string }): Promise<{
              files: Array<{ path: string }>;
              folders?: string[];
            }>;
          };
        }
      ).dohcDesktop;
      if (!api) return false;
      const result = await api.listWorkspaceFiles({ workspaceId: id });
      return (
        result.files.some((file) => file.path === expectedPath) ||
        (result.folders ?? []).includes(expectedPath)
      );
    },
    { expectedPath: path, id: workspaceId },
  );
}

// Waits until the engine owns the file under a stable object id, which a
// chat needs before it can link or mention it.
export async function waitForFileObjectId(
  page: Page,
  workspaceId: string,
  path: string,
): Promise<void> {
  await page.waitForFunction(
    async ({ id, filePath }) => {
      const api = (
        window as unknown as {
          dohcDesktop?: {
            listFileChats(payload: { workspaceId: string; path: string }): Promise<{
              fileObjectId: string | null;
            }>;
          };
        }
      ).dohcDesktop;
      if (!api) return false;
      const result = await api.listFileChats({ workspaceId: id, path: filePath });
      return result.fileObjectId !== null;
    },
    { id: workspaceId, filePath: path },
  );
}

function ancestorsOf(path: string): string[] {
  const segments = path.split("/");
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
}

export async function revealExplorerPath(page: Page, path: string): Promise<void> {
  assertSafeRelativePath(path);
  await openExplorerView(page);
  for (const folder of ancestorsOf(path)) {
    const row = explorerRow(page, folder);
    await expect(row).toBeVisible();
    if ((await row.getAttribute("aria-expanded")) !== "true") {
      await row.getByTestId("tree-row-chevron").click();
    }
  }
  await expect(explorerRow(page, path)).toBeVisible();
}

// An App's row in the sidebar's Apps section. A click opens the App.
export function explorerAppRow(page: Page, root: string) {
  return page.locator(`[data-testid="sidebar-app-row"][data-app-root=${cssString(root)}]`);
}

// Shows the left sidebar (idempotent: the title bar button toggles it, and a
// restored ui-state may bring it back hidden).
export async function showSidebar(page: Page): Promise<Locator> {
  const toggle = page.getByTestId("titlebar-primary-sidebar");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const panel = page.getByTestId(desktopPins.sidePanel);
  await expect(panel).toBeVisible();
  return panel;
}

// Opens one of the left sidebar panels from the activity rail (idempotent).
async function openRailPanel(
  page: Page,
  view: "explorer" | "search" | "chats" | "history" | "sharing",
): Promise<Locator> {
  const button = page.getByTestId(activityPin(view === "chats" ? "chat-list" : view));
  if ((await button.getAttribute("aria-pressed")) !== "true") {
    await button.click();
  }
  await expect(button).toHaveAttribute("aria-pressed", "true");
  const panel = page.getByTestId(desktopPins.sidePanel);
  await expect(panel).toBeVisible();
  return panel;
}

// Shows the sidebar's workspace tree, Pinned, Apps and Collections.
export async function openExplorerView(page: Page): Promise<void> {
  await openRailPanel(page, "explorer");
  await expect(page.getByTestId("file-tree")).toBeVisible();
}

// Shows Search in the sidebar and returns its view.
export async function openSearchView(page: Page): Promise<Locator> {
  await openRailPanel(page, "search");
  await expect(page.getByTestId("search-input")).toBeVisible();
  return page.getByTestId("search-view");
}

// Leaves Search for the workspace tree.
export async function closeSearchView(page: Page): Promise<void> {
  const search = page.getByTestId(activityPin("search"));
  if ((await search.getAttribute("aria-pressed")) === "true") {
    await page.getByTestId(activityPin("explorer")).click();
  }
  await expect(search).not.toHaveAttribute("aria-pressed", "true");
}

// Opens the workspace's Home canvas (already visible when no tabs are open, or via Command Palette).
export async function openWorkspaceHome(page: Page): Promise<Locator> {
  const start = page.getByTestId("start-surface");
  if (await start.isVisible()) return start;
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  await page.keyboard.type("Open Home");
  await palette.getByRole("option", { name: "Open Home", exact: true }).click();
  await expect(start).toBeVisible();
  return start;
}

// Opens the workspace's History sidebar panel.
export async function openHistoryView(page: Page): Promise<Locator> {
  return openRailPanel(page, "history");
}

// Opens the workspace's Sharing sidebar panel.
export async function openSharingView(page: Page): Promise<Locator> {
  await openRailPanel(page, "sharing");
  const view = page.getByTestId("sharing-view");
  await expect(view).toBeVisible();
  return view;
}

// Opens Settings from the activity rail (idempotent) and returns its dialog.
export async function openSettings(page: Page): Promise<Locator> {
  const dialog = page.getByTestId(desktopPins.settingsDialog);
  if (!(await dialog.isVisible())) {
    await page.getByTestId(activityPin("settings")).click();
  }
  await expect(dialog).toBeVisible();
  return dialog;
}

// Opens the right-hand About rail — the active file's chats, history and
// access (idempotent: the rail's visibility persists in ui-state, so a
// relaunch may restore it already open).
export async function openAboutPanel(page: Page): Promise<void> {
  const rail = page.getByTestId(desktopPins.aboutRail);
  if (!(await rail.isVisible())) {
    await page.getByTestId(desktopPins.titlebarAboutSidebar).click();
    await expect(rail).toBeVisible();
  }
}

// Opens the Chats sidebar panel from the activity rail. Rows are explorer-chat-row.
export async function showSidebarChats(page: Page): Promise<Locator> {
  const panel = await openRailPanel(page, "chats");
  const chats = panel.getByRole("region", {
    name: "Chats",
    exact: true,
  });
  await expect(chats).toBeVisible();
  return chats;
}

// A chat's row in the sidebar's Chats: a Group, an agent's chat or a direct
// message, by its title.
export async function sidebarChat(page: Page, title: string | RegExp): Promise<Locator> {
  return (await showSidebarChats(page)).getByTestId("explorer-chat-row").filter({ hasText: title });
}

// Opens a chat from the sidebar's Chats in its own tab.
export async function openSidebarChat(page: Page, title: string | RegExp): Promise<void> {
  const row = await sidebarChat(page, title);
  await expect(row).toBeVisible();
  await row.click();
}

// Opens the full Chats tab from the workspace sidebar and returns its directory:
// Posts, Groups, direct messages and agents. The Posts feed sits beside it.
export async function openChatsView(page: Page): Promise<Locator> {
  const directory = page.getByTestId("chats-view");
  if (!(await directory.isVisible())) {
    await page.getByTestId(activityPin("chats")).click();
  }
  await expect(directory).toBeVisible();
  return directory;
}

/** Opens the workspace Graph tab from the activity rail. */
export async function openGraphView(page: Page): Promise<Locator> {
  const button = page.getByTestId(activityPin("graph"));
  if ((await button.getAttribute("aria-current")) !== "page") {
    await button.click();
  }
  const graph = page.locator('[data-testid="graph-view"][data-variant="page"]');
  await expect(graph).toBeVisible();
  return graph;
}

export async function expectVisibleContent(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByText(text).first()).toBeVisible();
}

export async function createCanvas(page: Page) {
  const current = page.locator("[data-current-canvas]");
  const before = (await current.count()) ? await current.getAttribute("data-current-canvas") : null;
  if (before && !(await page.getByRole("navigation", { name: "Open canvases" }).count())) {
    await page.getByRole("button", { name: "Workspace menu" }).click();
    await page.getByRole("menuitem", { name: "New canvas", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
  }
  await expect(
    page.locator(`[data-current-canvas]:not([data-current-canvas="${before}"]) .cv-stage`),
  ).toBeVisible();
  return (await current.getAttribute("aria-label"))!;
}

// --- Canvas lists and apps (e2e port batch 5) ------------------------------

/** A widget on the current canvas, by its title. */
export function canvasWidget(page: Page, name: string): Locator {
  return page.getByRole("article", { name, exact: true });
}

/** Makes a new list from the Library and returns its widget on the current canvas. */
export async function createCanvasList(
  page: Page,
  name: string,
  view: "Table" | "Board" | "Calendar" = "Table",
): Promise<Locator> {
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Add to canvas" });
  await picker.getByRole("button", { name: view, exact: true }).click();
  await picker.getByRole("button", { name: `New ${view.toLowerCase()}`, exact: true }).click();
  const input = picker.getByRole("textbox", { name: "Name", exact: true });
  await expect(input).toBeFocused();
  await input.fill(name);
  await input.press("Enter");
  await expect(picker).toBeHidden();
  const list = canvasWidget(page, name);
  await expect(list).toBeVisible();
  return list;
}

/** Picks an item from a widget's Widget settings menu. */
export async function widgetMenu(widget: Locator, item: string): Promise<void> {
  await widget.getByRole("button", { name: "Widget settings", exact: true }).click();
  const entry = widget.page().getByRole("menuitem", { name: item, exact: true });
  await expect(entry).toBeEnabled();
  await entry.click();
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Searches the Library and places the one entry the pattern names, returning its widget. */
async function placeFromLibrary(page: Page, search: string, entry: RegExp): Promise<Locator> {
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Add to canvas" });
  await picker.getByRole("textbox", { name: "Search library", exact: true }).fill(search);
  const button = picker.getByRole("button", { name: entry });
  const title = entry.exec((await button.getAttribute("aria-label")) ?? "")?.[1];
  if (!title) throw new Error(`No Library entry matches ${entry}.`);
  await button.click();
  await expect(picker).toBeHidden();
  const widget = canvasWidget(page, title);
  await expect(widget).toBeVisible();
  return widget;
}

/** Places the app at this root from the Library and returns its widget on the current canvas. */
export function placeCanvasApp(page: Page, appRoot: string): Promise<Locator> {
  return placeFromLibrary(page, appRoot, new RegExp(`^Add (.+), app, ${escapeRegExp(appRoot)}$`));
}

/** Places a list's table, by its name and its list's name, from the Library on the current canvas. */
export function placeCanvasTable(page: Page, name: string, list = name): Promise<Locator> {
  return placeFromLibrary(
    page,
    name,
    new RegExp(`^Add (${escapeRegExp(name)}), table, ${escapeRegExp(list)}$`),
  );
}

/**
 * Places a workspace file from the Library on the current canvas and returns its widget.
 * A Markdown widget is titled without `.md`, and a file at the root has no folder.
 */
export function placeCanvasFile(page: Page, path: string): Promise<Locator> {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const markdown = /\.md$/i.test(name);
  const title = markdown ? name.slice(0, -3) : name;
  const folder = slash < 0 ? "" : `, ${escapeRegExp(path.slice(0, slash))}`;
  return placeFromLibrary(
    page,
    path,
    new RegExp(
      `^Add (${escapeRegExp(title)})${markdown ? escapeRegExp(name.slice(-3)) : ""}, file${folder}$`,
    ),
  );
}

/** Picks an item from a list widget's Manage list menu. */
export async function manageList(list: Locator, item: string): Promise<void> {
  await list.getByRole("button", { name: "Manage list", exact: true }).click();
  const entry = list.page().getByRole("menuitem", { name: item, exact: true });
  await expect(entry).not.toHaveAttribute("aria-disabled", "true");
  await entry.click();
}
