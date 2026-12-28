import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Layout, marker } from "../src/canvasLayout";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { requestCli, runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("a canvas comparison answers the original Room question with the chosen frame and note", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    // The image names sort in the opposite order to the choices.
    const images = [
      { option: "Daylight", path: "sunrise.png" },
      { option: "After dark", path: "night.png" },
    ];
    const screenshot = (theme: string) =>
      readFile(join(desktopRoot, "../../social-assets/readme", `desktop-${theme}.png`));
    await writeWorkspaceFiles(workspace, [
      { path: images[0]!.path, contents: await screenshot("light") },
      { path: images[1]!.path, contents: await screenshot("dark") },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await waitForCliEndpoint(workspace.homeDir);
    await createCanvas(page);
    const current = page.locator("[data-current-canvas]");
    const id = (await current.getAttribute("data-current-canvas"))!;
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const layout = Layout.parse(
      JSON.parse(await readFile(join(workspace.rootPath, marker(id)), "utf8")),
    );
    const { threadId, messageId } = await requestCli(workspace, "post", {
      group: layout.channelName,
      agent: "Studio",
      body: "Which frame should open the walkthrough?",
      needsDecision: true,
      options: images.map(({ option }) => option),
      attachments: images.map(({ path }) => path),
    });
    await runDohcCli(workspace, [
      "--json",
      "--as-agent",
      "canvas",
      "place",
      "--canvas",
      `canvas-${id}`,
      "--decision",
      JSON.stringify({ threadId, messageId, images }),
    ]);
    // Wait for the layout change as well as the Room message.
    await expect(current.locator("[data-cv-kind=decision]")).toHaveCount(1);
    await expect(current.getByRole("button", { name: "Compare on canvas" })).toBeVisible();

    await createCanvas(page);
    const badge = page.getByTestId("canvas-needs-you");
    await expect(badge).toHaveText("1");
    await badge.click();
    const widget = current.locator("[data-cv-kind=decision]");
    await expect(widget).toHaveAttribute("data-cv-active", "");
    await cameraStill(page);
    await expect(widget.locator(".cv-question-pin")).toBeInViewport();
    await expect(page.getByTestId("needs-you")).toHaveCount(0);
    for (const { option, path } of images) {
      const frame = widget.getByRole("button", { name: "Choose " + option }).locator("img");
      await expect(frame).toHaveAttribute("src", new RegExp(`/${path}`));
      await expect
        .poll(() => frame.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
    }
    const note = "Keep the daylight shot for the ending.";
    await widget.getByRole("button", { name: "Choose After dark" }).click();
    await widget.getByLabel("Note for this choice").fill(note);
    await expect(badge).toHaveText("1");
    await widget.getByRole("button", { name: "Send answer" }).click();
    await expect(widget.getByTestId("comparison-reply")).toContainText(note);
    await expect(badge).toHaveCount(0);
    const result = await requestCli(workspace, "show", { target: threadId, peek: true });
    if (!("messages" in result)) throw new Error("Expected the original Room thread");
    expect(result.messages).toHaveLength(2);
    const [question, reply] = result.messages;
    expect(question).toMatchObject({
      id: messageId,
      decisionState: "resolved",
      decisionChosenOption: "After dark",
      resolvedByMessageId: reply!.id,
    });
    expect(reply!.body).toBe("After dark\n\n" + note);

    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await expect(desktop.page.getByTestId("comparison-reply")).toContainText(note);
    await expect(desktop.page.getByTestId("needs-you-count")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
