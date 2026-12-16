import { expect, test } from "@playwright/test";
import { DOCUMENT_END } from "./helpers/keys";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@verification-smoke an editor change reaches disk and survives restart", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "proof.md", contents: "# Verification\n\nOriginal paragraph.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const opened = await openWorkspaceFromFirstRun(desktop.page, workspace);
    await waitForWorkspaceFile(desktop.page, opened.workspaceId, "proof.md");
    await explorerRow(desktop.page, "proof.md").click();
    const editor = desktop.page.getByTestId("markdown-editor");
    await expect(editor).toContainText("Original paragraph.");
    await editor.click();
    await desktop.page.keyboard.press(DOCUMENT_END);
    await desktop.page.keyboard.type(" Durable verification edit.");
    await expect(desktop.page.getByTestId("markdown-save-state")).toHaveAttribute(
      "data-state",
      "saved",
    );
    await expect
      .poll(() => readFile(join(workspace.rootPath, "proof.md"), "utf8"))
      .toMatch(/Durable verification edit\.\n$/);
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
    await waitForWorkspaceFile(desktop.page, opened.workspaceId, "proof.md");
    await explorerRow(desktop.page, "proof.md").click();
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(
      "Durable verification edit.",
    );
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    await desktop.close();
    desktop = null;
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@verification-smoke the canvas preview opens a local folder and remembers its file card", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const launch = () => launchDesktopApp({ workspace, env: { DOHC_CANVAS_PREVIEW: "1" } });
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "proof.md", contents: "# Notes\n\nOriginal.\n" },
    ]);
    desktop = await launch();
    const { page } = desktop;
    await expect(page.locator(".cv-top")).toHaveCSS("app-region", "drag");
    await page.getByRole("button", { name: "Open an existing folder" }).click();
    await page.getByRole("button", { name: "New canvas" }).click();
    await page.getByLabel("Canvas name").fill("Print fair");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByLabel("Search library").fill("proof.md");
    await page.getByRole("button", { name: /^Add proof\.md, file/ }).click();
    const editor = page.getByTestId("markdown-editor");
    await expect(editor).toContainText("Original.");
    await page.getByRole("button", { name: "Widget settings" }).click();
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    const notice = page.getByTestId("workspace-shell-notice");
    await expect(notice).toContainText("Removed from canvas.");
    await notice.getByRole("button", { name: "Undo" }).click();
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Saved from canvas.");
    await expect
      .poll(() => readFile(join(workspace.rootPath, "proof.md"), "utf8"))
      .toContain("Original. Saved from canvas.");
    await desktop.close();
    desktop = null;
    desktop = await launch();
    await expect(desktop.page.getByRole("button", { name: "Canvases" })).toHaveText("Print fair");
    await expect(desktop.page.getByTestId("markdown-editor")).toContainText(
      "Original. Saved from canvas.",
    );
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
