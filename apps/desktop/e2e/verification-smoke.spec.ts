import { expect, test } from "@playwright/test";
import { DOCUMENT_END } from "./helpers/keys";
import { readFile, writeFile } from "node:fs/promises";
import { testAgent } from "../src/testing/agentSettings";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@verification-smoke the canvas desktop opens a local folder and remembers its file card", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const launch = () => launchDesktopApp({ workspace });
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "proof.md", contents: "# Notes\n\n$$\nx^2\n$$\n\nOriginal.\n" },
    ]);
    desktop = await launch();
    const { page } = desktop;
    await expect(page.locator(".cv-top")).toHaveCSS("app-region", "drag");
    await page.getByRole("button", { name: "Open an existing folder" }).click();
    await page.getByRole("button", { name: "New canvas" }).click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    const composer = page.getByTestId("chats-lane-composer");
    await expect(composer).toBeFocused();
    await expect(page.getByText("Set up an agent")).toHaveCount(0);
    await page.keyboard.type("Plan my display");
    await expect(composer).toHaveValue("Plan my display");
    await page.getByRole("button", { name: "Workspace menu" }).click();
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    await page.getByLabel("Canvas name").fill("Print fair");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('link[rel="stylesheet"]')).some((link) =>
          link.getAttribute("href")?.includes("katex"),
        ),
      ),
    ).toBe(false);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByLabel("Search library").fill("proof.md");
    await page.getByRole("button", { name: /^Add proof\.md, file/ }).click();
    const editor = page.getByTestId("markdown-editor");
    await expect(editor).toContainText("Original.");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const mathml = document.querySelector(".katex .katex-mathml");
          return mathml ? getComputedStyle(mathml).clipPath : null;
        }),
      )
      .toBe("inset(50%)");
    await page
      .locator('[data-cv-kind="file"]')
      .getByRole("button", { name: "Widget settings" })
      .click();
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    const notice = page.getByTestId("workspace-shell-notice");
    await expect(notice).toContainText("Removed from canvas.");
    const gap = await page.getByTestId("notice-toasts").evaluate((stack) => {
      const tools = document.querySelector(".cv-actions")!;
      return tools.getBoundingClientRect().top - stack.getBoundingClientRect().bottom;
    });
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(32);
    await notice.getByRole("button", { name: "Undo" }).click();
    await editor.getByText("Original.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Saved from canvas.");
    await expect
      .poll(() => readFile(join(workspace.rootPath, "proof.md"), "utf8"))
      .toContain("Original. Saved from canvas.");
    await desktop.close();
    desktop = null;
    desktop = await launch();
    await expect(desktop.page.locator("[data-current-canvas]")).toHaveAccessibleName("Print fair");
    await expect(desktop.page.getByTestId("chats-lane-composer")).toHaveValue("Plan my display");
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(
      "Original. Saved from canvas.",
    );
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@verification-smoke a first canvas starts a note, a new table starts its first record, and every folder opens", async () => {
  const workspace = await createTempWorkspace();
  const folders = Array.from({ length: 8 }, (_, i) => `Folder ${String(i + 1)}`);
  await writeWorkspaceFiles(workspace, [
    ...folders.map((folder) => ({ path: `${folder}/About.md`, contents: `# ${folder}\n` })),
    ...Array.from({ length: 5 }, (_, i) => ({ path: `Note ${String(i + 1)}.md`, contents: "" })),
  ]);
  const desktop = await launchDesktopApp({ workspace });
  try {
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    await page
      .locator("[data-current-canvas] .cv-welcome")
      .getByRole("button", { name: "Note", exact: true })
      .click();
    const note = page.getByTestId("markdown-editor");
    await expect(note).toBeFocused();
    await page.keyboard.type("Pack the tent");
    await expect(note).toContainText("Pack the tent");

    await button("Add").hover();
    await button("Table").click();
    await button("New table").click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Packing");
    await page.keyboard.press("Enter");
    const table = page.getByRole("article", { name: "Packing", exact: true });
    await expect(table.locator("[data-cell-editor] input")).toBeFocused();
    await page.keyboard.type("Rain jacket");
    await page.keyboard.press("Enter");
    await expect(table).toContainText("Rain jacket");
    await page.keyboard.press("Escape");

    await button("Add").click();
    await button("Files").click();
    await expect(page.locator(".cv-add-results .cv-add-entry").first()).toBeVisible();
    const covered = await page.locator(".cv-add-results .cv-add-entry").evaluateAll((tiles) => {
      const boxes = tiles.map((tile) => tile.getBoundingClientRect());
      return boxes.filter((a, i) =>
        boxes.some(
          (b, j) =>
            j > i &&
            a.left < b.right - 1 &&
            b.left < a.right - 1 &&
            a.top < b.bottom - 1 &&
            b.top < a.bottom - 1,
        ),
      ).length;
    });
    expect(covered).toBe(0);
    for (const folder of [folders[0]!, folders.at(-1)!]) {
      await page.getByRole("button", { name: folder }).first().click();
      await expect(page.getByRole("button", { name: /About\.md/ }).first()).toBeVisible();
      await page.getByRole("button", { name: "Back", exact: true }).first().click();
    }
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@verification-smoke New canvas opens Room on demand and keeps each conversation separate", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const launch = () => launchDesktopApp({ workspace });
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await writeFile(
      join(workspace.homeDir, "dohc-settings.json"),
      JSON.stringify({
        version: 2,
        agents: { nova: testAgent({ name: "Nova" }), default: testAgent({ name: "Other" }) },
      }),
    );
    desktop = await launch();
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await expect(page.locator(".cv-bar")).toHaveText("dohc");
    await expect(button("Workspace menu")).toHaveCount(0);
    await button("Settings").click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await page.keyboard.press("Escape");
    await button("New canvas").click();
    await page
      .locator("[data-current-canvas] .cv-welcome")
      .getByRole("button", { name: "Room" })
      .click();
    const input = page.getByTestId("chats-lane-composer");
    await expect(input).toBeFocused();
    await expect(page.getByText("Nova will reply")).toHaveCount(0);
    await expect(page.locator(".cv-card")).toHaveCount(1);
    await page.keyboard.type("Design a flyer");
    await expect(input).toHaveValue("Design a flyer");
    await button("Zoom out").click();
    await expect(page.locator("#cv-reset")).toHaveText("83%");
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "New canvas" }).click();
    await page
      .locator("[data-current-canvas] .cv-welcome")
      .getByRole("button", { name: "Room" })
      .click();
    await expect(page.locator(".cv-tabs [aria-current=page]")).toHaveText("Canvas 2");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.getByText("Nova will reply")).toHaveCount(0);
    const tabs = page.getByRole("navigation", { name: "Open canvases" }).getByRole("button");
    await expect(tabs).toHaveText(["Canvas", "Canvas 2"]);
    await button("Canvas").dragTo(button("Canvas 2"));
    await expect(tabs).toHaveText(["Canvas 2", "Canvas"]);
    await expect(button("Canvas 2")).toHaveAttribute("aria-current", "page");
    await button("Canvas").press("Alt+ArrowLeft");
    await expect(tabs).toHaveText(["Canvas", "Canvas 2"]);
    await expect(button("Canvas")).toBeFocused();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(tabs).toHaveText(["Canvas 2", "Canvas"]);
    await button("New canvas").click();
    await page
      .locator("[data-current-canvas] .cv-welcome")
      .getByRole("button", { name: "Room" })
      .click();
    await expect(tabs).toHaveText(["Canvas 2", "Canvas", "Canvas 3"]);
    await expect(button("Canvas 3")).toHaveAttribute("aria-current", "page");
    await button("All canvases").click();
    await expect(page.locator(".cv-option .cv-canvas-name")).toHaveText([
      "Canvas 2",
      "Canvas",
      "Canvas 3",
    ]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".cv-option [data-cv-open]").nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await button("Canvas").click();
    await expect(page.getByText("Nova will reply")).toHaveCount(0);
    await expect(input).toHaveValue("Design a flyer");
    await expect(page.locator("#cv-reset")).toHaveText("83%");
    await button("Widget settings").click();
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    await expect(input).toHaveCount(0);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    desktop = await launch();
    const reopened = desktop.page;
    await expect(reopened.locator(".cv-welcome")).toBeVisible();
    await expect(reopened.locator(".cv-tabs button")).toHaveText([
      "Canvas 2",
      "Canvas",
      "Canvas 3",
    ]);
    await expect(reopened.locator("#cv-reset")).toHaveText("83%");
    await reopened.getByRole("button", { name: "Add", exact: true }).click();
    await reopened
      .getByRole("dialog", { name: "Add to canvas" })
      .getByRole("button", { name: "Room", exact: true })
      .click();
    const restored = reopened.getByTestId("chats-lane-composer");
    await expect(restored).toBeFocused();
    await expect(restored).toHaveValue("Design a flyer");
    await expect(reopened.getByText("Nova will reply")).toHaveCount(0);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@artifact-proof a failing run keeps its desktop evidence", async () => {
  test.skip(
    process.env.DOHC_QA_ARTIFACT_PROBE !== "1",
    "Only the artifact verifier invokes this intentional failure.",
  );
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    await expect(desktop.page.getByTestId("first-run-open-share")).toBeVisible();
    await desktop.page.evaluate(() => console.log("verification-artifact-sentinel"));
    expect("intentional artifact probe").toBe("failure required");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
