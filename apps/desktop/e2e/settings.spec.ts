import { holdSystemClipboard } from "./helpers/systemClipboard";
import { test, expect, type Page } from "@playwright/test";
import { readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonicalWorkspaceRoot } from "../src/workspaces/createWorkspaceFolder";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { installFakeAgentTools } from "./helpers/agentTools";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openCanvasSettings,
  openHomeFile,
  openWorkspaceFromFirstRun,
  seedWorkspaceSettings,
  setCanvasTheme,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

const FATAL_LOG_PATTERNS = [
  /MODULE_NOT_FOUND/,
  /Uncaught (Error|Exception)/i,
  /Cannot find module/,
  /Unable to load preload script/,
  /Renderer process crashed/i,
  /ERR_FILE_NOT_FOUND/,
  /blocked by CORS policy/,
];

function fatalLogs(desktop: LaunchedDesktopApp): string[] {
  return desktop.logs
    .map((entry) => entry.text)
    .filter((text) => FATAL_LOG_PATTERNS.some((pattern) => pattern.test(text)));
}

async function openWorkspace(
  temp: TempWorkspace,
  env?: NodeJS.ProcessEnv,
): Promise<LaunchedDesktopApp> {
  const desktop = await launchDesktopApp({ workspace: temp, env });
  await openWorkspaceFromFirstRun(desktop.page, temp);
  return desktop;
}

async function closeSettings(page: Page) {
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toHaveCount(0);
}

test("@settings-smoke opens settings and survives a basic appearance edit", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp);
    const page = desktop.page;
    await setCanvasTheme(page, "dark");
    const settings = await openCanvasSettings(page);
    await expect(settings.getByRole("button", { name: "dark", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await closeSettings(page);
    await openCanvasSettings(page);
    expect(fatalLogs(desktop)).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("draws a switch's thumb inside its track, on and off", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp);
    const page = desktop.page;
    await (await openCanvasSettings(page)).getByTestId("canvas-settings-privacy").click();
    const privacy = page.getByRole("dialog", { name: "Privacy", exact: true });
    const toggle = privacy.getByRole("switch", { name: "Ask before opening external links" });
    await expect(toggle).toBeEnabled();
    // Where the thumb sits: inside the track, at the end for its state.
    const thumbPlace = () =>
      toggle.evaluate((element) => {
        const track = element.getBoundingClientRect();
        const thumb = element.querySelector("span")!.getBoundingClientRect();
        if (thumb.left < track.left || thumb.right > track.right) return "outside";
        return thumb.left + thumb.width / 2 > track.left + track.width / 2 ? "end" : "start";
      });

    for (const [checked, place] of [
      ["true", "end"],
      ["false", "start"],
    ] as const) {
      if ((await toggle.getAttribute("aria-checked")) !== checked) await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", checked);
      await expect.poll(thumbPlace).toBe(place);
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("theme setting persists across a restart", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp);
    await setCanvasTheme(desktop.page, "dark");

    await desktop.close();
    desktop = await openWorkspace(temp);
    await expect
      .poll(() => desktop!.page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("MCP config copies the canonical workspace path", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp, await installFakeAgentTools(temp));
    const page = desktop.page;
    // Agents shows on a canvas.
    await createCanvas(page);
    await (
      await openCanvasSettings(page)
    )
      .getByRole("button", { name: "Agents", exact: true })
      .click();
    await expect(page.getByRole("dialog", { name: "Agents", exact: true })).toBeVisible();
    const canonicalRootPath = canonicalWorkspaceRoot(temp.rootPath);
    await page.getByTestId("agent-add").click();
    const sheet = page.getByTestId("agent-add-sheet");
    await sheet.getByTestId("agent-runs-with-mcp").click();
    await sheet.getByTestId("agent-add-name").fill("Terminal");
    await sheet.getByTestId("agent-add-next").click();
    await sheet.getByTestId("agent-add-confirm").click();
    await expect(sheet).toHaveCount(0);
    const added = page.locator('[data-testid="agent-row"][aria-label="Terminal"]');
    await expect(added).toHaveCount(1);
    const agentId = await added.getAttribute("data-agent-id");
    await added.click();
    const agent = page.getByTestId("agent-page");
    const copy = agent.getByTestId("mcp-config-copy");
    await expect(copy).toBeEnabled();
    const shown = agent.getByTestId("mcp-config");
    // Each copy makes a new secret, which the config then shows.
    await expect(shown).toContainText("Copy to make this agent's secret");
    const secrets = new Set<string>();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = await shown.innerText();
      const snippet = await holdSystemClipboard(test.info(), async (remainingMs) => {
        await copy.click({ timeout: remainingMs() });
        await expect(shown).not.toHaveText(before, { timeout: remainingMs() });
        const text = await shown.innerText();
        await expect
          .poll(
            async () =>
              (await desktop!.app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll(
                "\r\n",
                "\n",
              ),
            { timeout: remainingMs() },
          )
          .toBe(text);
        return text;
      });
      const { env } = (
        JSON.parse(snippet) as { mcpServers: { dohc: { env: Record<string, string> } } }
      ).mcpServers.dohc;
      expect(env.DOHC_AGENT_SECRET).toMatch(/^[a-f0-9]{64}$/);
      secrets.add(env.DOHC_AGENT_SECRET!);
    }
    expect(secrets.size).toBe(2);
    const config = JSON.parse(await shown.innerText()) as {
      mcpServers: { dohc: { args: string[] } };
    };
    const args = config.mcpServers.dohc.args;
    const workspace = args.indexOf("--workspace");
    expect(args.slice(workspace, workspace + 2)).toEqual([
      "--workspace",
      resolve(canonicalRootPath),
    ]);
    expect(args.slice(-2)).toEqual(["--agent-id", agentId]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("corrupt settings recover with a warning and a usable dialog", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    await writeFile(join(temp.homeDir, "dohc-settings.json"), "{not json");
    desktop = await openWorkspace(temp);
    const page = desktop.page;
    // The warning names the file and is filed in Notices.
    await page.getByTestId("notice-center-toggle").click();
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    const warning = notices
      .locator("[data-notice-row]")
      .filter({ hasText: "dohc-settings.json" })
      .filter({ hasText: "it is not valid JSON" });
    await expect(warning).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(notices).toHaveCount(0);
    // Settings still opens and reads the defaults.
    const settings = await openCanvasSettings(page);
    await expect(settings.getByRole("button", { name: "system", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(fatalLogs(desktop)).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// The canvas tabs fade their fill, so a theme change that let transitions
// run would paint them from the old colors while the rest changed at once.
const TABS = {
  "active tab": '.cv-tabs button[aria-current="page"]',
  "other tab": ".cv-tabs button:not([aria-current])",
};
const SETTINGS_SURFACES = { ...TABS, settings: ".cv-panel" };
const EDITOR_SURFACES = {
  ...TABS,
  "note window": '[data-testid="canvas-file-modal"]',
  editor: '[data-testid="canvas-file-modal"] [data-testid="markdown-editor"]',
};

interface ThemeWatch {
  colors(): Record<string, string>;
  firstFrame: Promise<Record<string, string>>;
}

async function watchNextThemeChange(page: Page, surfaces: Record<string, string>): Promise<void> {
  await page.evaluate((surfaces) => {
    const colors = () =>
      Object.fromEntries(
        Object.entries(surfaces).flatMap(([name, selector]) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`no ${name} on the page`);
          const style = getComputedStyle(element);
          return [
            [`${name} fill`, style.backgroundColor],
            [`${name} text`, style.color],
          ];
        }),
      );
    colors();
    const firstFrame = new Promise<Record<string, string>>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        requestAnimationFrame(() => resolve(colors()));
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    });
    (window as Window & { themeWatch?: ThemeWatch }).themeWatch = { colors, firstFrame };
  }, surfaces);
}

async function expectThemeChangeInOneFrame(page: Page): Promise<void> {
  const first = await page.evaluate(
    () => (window as Window & { themeWatch?: ThemeWatch }).themeWatch!.firstFrame,
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.getAnimations().some((animation) => animation instanceof CSSTransition),
      ),
    )
    .toBe(false);
  const settled = await page.evaluate(() =>
    (window as Window & { themeWatch?: ThemeWatch }).themeWatch!.colors(),
  );
  expect(first).toEqual(settled);
}

test("a theme change repaints the canvas tabs and an open note in one frame", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    const lines = Array.from({ length: 120 }, (_, index) => `Line ${index} of the plan.`);
    await writeWorkspaceFiles(temp, [
      { path: "notes.md", contents: `# Notes\n\n${lines.join("\n\n")}\n` },
    ]);
    desktop = await openWorkspace(temp);
    const page = desktop.page;
    // Two canvases, so one tab is current and one is not.
    await createCanvas(page);
    await createCanvas(page);
    await expect(page.locator(".cv-tabs button")).toHaveCount(2);

    await setCanvasTheme(page, "light");
    const settings = await openCanvasSettings(page);
    await watchNextThemeChange(page, SETTINGS_SURFACES);
    await settings.getByRole("button", { name: "dark", exact: true }).click();
    await expectThemeChangeInOneFrame(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // Following the system, the change keeps the editor, its scroll and its
    // selection. Playwright's page starts with a light color scheme.
    await settings.getByRole("button", { name: "system", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await closeSettings(page);
    const note = await openHomeFile(page, "notes.md");
    // A note opens to read, and its editor takes edits once the engine binds
    // it. Before that, Shift+End selects nothing.
    const editor = note.locator(
      '[data-testid="markdown-editor"][data-note-format="2"][contenteditable="true"]',
    );
    await expect(editor).toContainText("Line 119 of the plan.");
    // The note window scrolls its editor.
    await editor.evaluate((element) => {
      let scroller: HTMLElement | null = element as HTMLElement;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight) {
        scroller = scroller.parentElement;
      }
      if (!scroller) throw new Error("nothing scrolls the note");
      scroller.dataset.themedScroller = "";
      scroller.scrollTop = 600;
      (window as Window & { themedEditor?: Element }).themedEditor = element;
    });
    await editor.getByText("Line 40 of the plan.", { exact: true }).click();
    // Select the line through the editor, which sets its own state and the
    // page's together. A keyboard selection reaches the editor only when
    // selectionchange arrives, and a redraw before then puts the old caret back.
    type TiptapElement = Element & {
      editor?: {
        state: {
          selection: { from: number; to: number };
          doc: {
            textBetween(from: number, to: number): string;
            descendants(
              visit: (node: { isTextblock: boolean; textContent: string }, pos: number) => void,
            ): void;
          };
        };
        commands: { setTextSelection(range: { from: number; to: number }): boolean };
      };
    };
    await editor.evaluate((element, text) => {
      const tiptap = (element as TiptapElement).editor;
      if (!tiptap) throw new Error("the note has no editor");
      let from = -1;
      tiptap.state.doc.descendants((node, pos) => {
        if (from < 0 && node.isTextblock && node.textContent === text) from = pos + 1;
      });
      if (from < 0) throw new Error(`no "${text}" in the note`);
      tiptap.commands.setTextSelection({ from, to: from + text.length });
    }, "Line 40 of the plan.");
    const editorSelection = () =>
      editor.evaluate((element) => {
        const state = (element as TiptapElement).editor?.state;
        return state ? state.doc.textBetween(state.selection.from, state.selection.to) : null;
      });
    await expect.poll(editorSelection).toBe("Line 40 of the plan.");
    const editorState = async () => ({
      ...(await page.evaluate(() => ({
        sameEditor:
          document.querySelector(
            '[data-testid="canvas-file-modal"] [data-testid="markdown-editor"][data-note-format="2"][contenteditable="true"]',
          ) === (window as Window & { themedEditor?: Element }).themedEditor,
        scrollTop: document.querySelector<HTMLElement>("[data-themed-scroller]")!.scrollTop,
        selection: getSelection()?.toString(),
      }))),
      editorSelection: await editorSelection(),
    });
    const before = await editorState();
    expect(before.sameEditor).toBe(true);
    expect(before.scrollTop).toBeGreaterThan(0);
    expect(before.selection).toBe("Line 40 of the plan.");
    await page.evaluate(async () => {
      const element = document.body.appendChild(document.createElement("div"));
      element.id = "running-transition";
      element.style.transition = "opacity 60s linear";
      void getComputedStyle(element).opacity;
      element.style.opacity = "0";
      await element.getAnimations()[0]!.ready;
    });
    await watchNextThemeChange(page, EDITOR_SURFACES);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(
      await page.locator("#running-transition").evaluate((element) => {
        const playState = element.getAnimations()[0]?.playState;
        element.remove();
        return playState;
      }),
    ).toBe("running");
    await expectThemeChangeInOneFrame(page);
    expect(await editorState()).toEqual(before);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Where pasted images go has no control on the canvas. It is a workspace
// setting in .dohc/local/settings.local.json, read on every paste.
test("a pasted image lands where the workspace's attachment setting says", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.md", contents: "# Plan\n\nPaste here.\n" },
    ]);
    await seedWorkspaceSettings(temp, { files: { attachmentLocation: "same-folder" } });
    desktop = await openWorkspace(temp);
    const note = await openHomeFile(desktop.page, "notes/plan.md");
    // The editor takes edits once the engine binds the note.
    const editor = note.locator(
      '[data-testid="markdown-editor"][data-note-format="2"][contenteditable="true"]',
    );
    await editor.getByText("Paste here.", { exact: true }).click();
    await editor.evaluate((element) => {
      const png = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        ),
        (char) => char.charCodeAt(0),
      );
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([png], "dot.png", { type: "image/png" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    });
    await expect(editor.locator("img").first()).toBeVisible();
    // Same folder puts the image beside the note, where the default would
    // have made notes/assets.
    const notes = join(temp.rootPath, "notes");
    await expect
      .poll(async () => (await readdir(notes)).filter((name) => name.endsWith(".png")).length, {
        timeout: 20_000,
      })
      .toBe(1);
    expect(await readdir(notes)).not.toContain("assets");
    expect(fatalLogs(desktop)).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("settings remains usable down to the minimum supported renderer viewport", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp);
    // Pin CSS viewport dimensions so native window frame and DPI rounding
    // do not decide which responsive layout this test covers.
    for (const [width, height] of [
      [1040, 760],
      [920, 700],
      [840, 620],
    ]) {
      await desktop.page.setViewportSize({ width, height });
      await expect
        .poll(() => desktop!.page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
        .toEqual({ width, height });
      const dialog = await openCanvasSettings(desktop.page);
      await expect
        .poll(() =>
          dialog.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return (
              rect.left >= 0 &&
              rect.top >= 0 &&
              rect.right <= innerWidth &&
              rect.bottom <= innerHeight
            );
          }),
        )
        .toBe(true);
      // Its last row can be reached.
      const last = dialog.getByRole("button", { name: "Open settings file", exact: true });
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      const closeButton = dialog.getByRole("button", { name: "Close", exact: true });
      await expect(closeButton).toBeVisible();
      await expect(closeButton).toBeInViewport({ ratio: 1 });
      await closeSettings(desktop.page);
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a press outside closes the dialog on top, then Settings", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await openWorkspace(temp);
    const page = desktop.page;
    // Agents shows on a canvas.
    await createCanvas(page);
    await (
      await openCanvasSettings(page)
    )
      .getByRole("button", { name: "Agents", exact: true })
      .click();
    const agents = page.getByRole("dialog", { name: "Agents", exact: true });
    await expect(agents).toBeVisible();
    await page.getByTestId("agent-add").click();
    const addSheet = page.getByTestId("agent-add-sheet");
    await expect(addSheet).toBeVisible();
    // The bottom-left corner of the window: outside both panels.
    const pressOutside = async () =>
      page.mouse.click(8, (await page.evaluate(() => innerHeight)) - 8);

    await pressOutside();
    await expect(addSheet).toBeHidden();
    await expect(agents).toBeVisible();

    // Agents is a page of Settings, so the next press goes back to Settings.
    await pressOutside();
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();

    await pressOutside();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
