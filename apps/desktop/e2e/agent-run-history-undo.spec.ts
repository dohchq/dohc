import { expect, test, type Locator, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  PlanUndoAgentRunResult,
  UndoAgentRunResult,
} from "@dohc/workspace-contracts/agent-run-undo";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { openAgentRoom } from "./helpers/agentTools";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  type TempWorkspace,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const REPORT = "done: checked the exports";
const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
// Screenshots for a PR, when set.
const shotDir = process.env.UNDO_RUN_SHOT_DIR;

// Nova, the Room's agent, writes each listed file through dohc as its run, then replies.
async function seedWritingAgent(
  temp: TempWorkspace,
  writes: ReadonlyArray<{ path: string; content: string }>,
): Promise<void> {
  const writesFile = join(temp.baseDir, "writes.json");
  await writeFile(writesFile, JSON.stringify(writes));
  const quoted = (value: string) => `"${value.replaceAll('"', '\\"')}"`;
  const settings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    profile: { preferredName: "Sam" },
    agents: {
      default: {
        name: "Nova",
        hue: "olive",
        launch: { command: `node ${quoted(fakeRunner)} write-files ${quoted(writesFile)}` },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 1,
      },
    },
  };
  await writeFile(join(temp.homeDir, USER_SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`);
}

// The canvas the Room sits on, as its layout file's path.
async function canvasLayoutPath(temp: TempWorkspace): Promise<string> {
  const folders = (await readdir(temp.rootPath)).filter((name) => name.startsWith("canvas-"));
  expect(folders).toHaveLength(1);
  return `${folders[0]}/canvas.dohc.json`;
}

// Asks the Room's agent and returns its reply once the run has ended.
async function askAndWaitForRun(room: Locator, ask: string): Promise<Locator> {
  const composer = room.getByTestId("chats-lane-composer");
  await composer.fill(ask);
  await composer.press("Enter");
  const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
  await expect(reply).toHaveCount(1);
  await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);
  return reply;
}

// Opens Run details from a Room message's More menu.
async function openRunDetails(page: Page, message: Locator): Promise<Locator> {
  await message.hover();
  await message.getByTestId("chats-lane-more").click();
  await page.getByTestId("chats-lane-more-run-details").click();
  const details = message.getByTestId("chats-lane-run-details");
  await expect(details).toBeVisible();
  return details;
}

async function closeHistory(modal: Locator): Promise<void> {
  await modal.getByRole("button", { name: "Close", exact: true }).click();
  await expect(modal).toBeHidden();
}

async function shot(page: Page, name: string): Promise<void> {
  if (shotDir)
    await page.screenshot({ path: join(shotDir, `${name}.png`), animations: "disabled" });
}

test("Undo run in a Room run's details undoes only the files nothing changed since, and its Notice puts them back", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-e2e");
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.txt", contents: "Initial plan\n" },
      { path: "notes/budget.txt", contents: "Initial budget\n" },
    ]);
    await seedWritingAgent(temp, [
      { path: "notes/plan.txt", content: "Nova plan update\n" },
      { path: "notes/budget.txt", content: "Nova budget update\n" },
      { path: "notes/checklist.txt", content: "Nova checklist\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    // History has the new canvas before the ask, so the run holds only Nova's files.
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    const layoutChanges = async () =>
      (
        JSON.parse((await runDohcCli(temp, ["--json", "history", "list", layout])).stdout) as {
          count: number;
        }
      ).count;
    await expect.poll(layoutChanges, { timeout: 60_000 }).toBeGreaterThan(0);
    const reply = await askAndWaitForRun(room, "update the notes");
    expect(await readFile(join(temp.rootPath, "notes/plan.txt"), "utf8")).toBe(
      "Nova plan update\n",
    );

    // The person changes one of Nova's files after the run. History groups
    // the run's three files and shows the person's change on its own.
    await writeWorkspaceFiles(temp, [
      { path: "notes/budget.txt", contents: "Person budget update\n" },
    ]);
    let history = await openHomeHistory(page);
    const novaRun = history
      .getByTestId("engine-moment-group")
      .filter({ has: page.getByTestId("engine-moment-group-source").filter({ hasText: "Nova" }) });
    await expect(novaRun.getByTestId("engine-moment-group-toggle")).toContainText("3 files");
    await expect(novaRun.getByTestId("engine-moment-group-toggle")).toContainText("Agent run");
    await expect(
      history
        .locator('[data-testid="engine-moment-open"][data-moment-path="notes/budget.txt"]')
        .first()
        .getByTestId("engine-moment-source"),
    ).toHaveText("Changed on disk");
    await closeHistory(history);

    const details = await openRunDetails(page, reply);
    await shot(page, "run-details");
    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    await expect(dialog).toContainText("Undo changes from Nova");
    await expect(dialog).toContainText("Files saved while Nova was running on the active version.");
    await expect(
      dialog.locator(
        '[data-testid="agent-run-undo-restorable-item"][data-undo-path="notes/plan.txt"]',
      ),
    ).toContainText("Restore earlier version");
    await expect(
      dialog.locator(
        '[data-testid="agent-run-undo-restorable-item"][data-undo-path="notes/checklist.txt"]',
      ),
    ).toContainText("Remove created file");
    await expect(
      dialog.locator(
        '[data-testid="agent-run-undo-skipped-item"][data-skip-path="notes/budget.txt"]',
      ),
    ).toContainText("Changed again after this agent run.");
    const confirm = dialog.getByTestId("agent-run-undo-confirm");
    await expect(confirm).toHaveText("Undo 2 files");
    await shot(page, "undo-dialog");
    await confirm.click();
    await expect(dialog).toBeHidden();

    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Initial plan\n");
    await expect.poll(() => existsSync(join(temp.rootPath, "notes/checklist.txt"))).toBe(false);
    expect(await readFile(join(temp.rootPath, "notes/budget.txt"), "utf8")).toBe(
      "Person budget update\n",
    );
    const notice = page.getByTestId("workspace-shell-notice");
    await expect(notice).toContainText("Undid 2 files (1 skipped).");
    await shot(page, "undo-notice");

    // The Notice's Undo shows what goes back before it puts Nova's changes back.
    await notice.getByRole("button", { name: "Undo" }).click();
    const reverse = page.getByTestId("agent-run-undo-dialog");
    await expect(reverse).toContainText("Undo restore");
    await expect(reverse.getByTestId("agent-run-undo-restorable-item")).toHaveCount(2);
    await reverse.getByTestId("agent-run-undo-confirm").click();
    await expect(reverse).toBeHidden();
    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Nova plan update\n");
    await expect
      .poll(async () =>
        readFile(join(temp.rootPath, "notes/checklist.txt"), "utf8").catch(() => ""),
      )
      .toBe("Nova checklist\n");

    // History keeps each pass as one group, which can be undone from there too.
    history = await openHomeHistory(page);
    const undid = history
      .getByTestId("engine-moment-group")
      .filter({ hasText: "Undid agent run" })
      .first();
    await expect(undid).toContainText("2 files");
    await undid.getByTestId("engine-moment-group-toggle").click();
    await expect(undid.getByTestId("engine-moment-undo-restore-batch")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Undo run restores a one-file run that an agent's undo left to the person at the window", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-single-e2e");
    await writeWorkspaceFiles(temp, [{ path: "notes/plan.txt", contents: "Initial plan\n" }]);
    await seedWritingAgent(temp, [{ path: "notes/plan.txt", content: "Nova plan update\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    // Asked right after the canvas is made, as a person would on first use.
    const reply = await askAndWaitForRun(room, "update the plan");
    const layout = await canvasLayoutPath(temp);
    const details = await openRunDetails(page, reply);
    const runId = (await details.getByTestId("chats-run-id").textContent())!;

    // An agent plans and undoes the same run through the CLI. This window shows
    // the workspace, so the operation leaves the file to the person here.
    await waitForCliEndpoint(temp.homeDir);
    const plan = JSON.parse(
      (await runDohcCli(temp, ["history", "agent-run-plan", runId, "--json"])).stdout,
    ) as PlanUndoAgentRunResult;
    expect(plan.agentName).toBe("Nova");
    expect(plan.restorable).toEqual([]);
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({ path: "notes/plan.txt", reason: "other-window" }),
    );
    const agentUndo = JSON.parse(
      (await runDohcCli(temp, ["history", "undo-agent-run", runId, plan.planToken, "--json"]))
        .stdout,
    ) as UndoAgentRunResult;
    expect(agentUndo.restored).toEqual([]);
    expect(await readFile(join(temp.rootPath, "notes/plan.txt"), "utf8")).toBe(
      "Nova plan update\n",
    );

    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    await expect(dialog).toContainText("Undo changes from Nova");
    await expect(
      dialog.locator(
        '[data-testid="agent-run-undo-restorable-item"][data-undo-path="notes/plan.txt"]',
      ),
    ).toContainText("Restore earlier version");
    // Capture may credit the run with the new canvas. Undo run never offers it.
    await expect(dialog.getByTestId("agent-run-undo-restorable-item")).toHaveCount(1);
    const confirm = dialog.getByTestId("agent-run-undo-confirm");
    await expect(confirm).toHaveText("Undo 1 file");
    await confirm.click();
    await expect(dialog).toBeHidden();

    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Initial plan\n");
    await expect(page.getByTestId("workspace-shell-notice")).toContainText(/Undid 1 file\b/);
    expect(existsSync(join(temp.rootPath, layout))).toBe(true);
    await expect(room.getByTestId("chats-lane-composer")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
