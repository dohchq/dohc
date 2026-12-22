import { expect, test, type Locator, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  PlanUndoAgentRunResult,
  UndoAgentRunResult,
} from "@dohc/workspace-contracts/agent-run-undo";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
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
// A drawing with nothing on it yet, as a first mark's file starts.
// The first bytes of a PNG, which is enough for an attachment.
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
const EMPTY_SCENE = `${JSON.stringify({ type: "excalidraw", version: 2, source: "dohc", elements: [], appState: {}, files: {} })}\n`;
const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
const mcpServer = resolve(desktopRoot, "../../packages/mcp/bin/dohc-mcp.js");
// Screenshots for a PR, when set.
const shotDir = process.env.UNDO_RUN_SHOT_DIR;

// Nova, the Room's agent, writes each listed file through dohc as its run, then replies.
// An entry with `place` puts that file on the Room's canvas instead.
// With `gate`, the run writes `started` in that folder and waits for `go` before it writes.
async function seedWritingAgent(
  temp: TempWorkspace,
  writes: ReadonlyArray<{ path: string; content: string } | { place: string }>,
  gate?: string,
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
        launch: {
          command: `node ${quoted(fakeRunner)} write-files ${quoted(writesFile)}${gate ? ` ${quoted(gate)}` : ""}`,
        },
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

test("Undo run, from a Room run's details or from History, undoes only the files nothing changed since, and its Notice puts them back", async () => {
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

    // Run details offers Undo run. History offers the same, with the same preview.
    const details = await openRunDetails(page, reply);
    await shot(page, "run-details");
    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    const preview = dialog.locator(
      '[data-testid="agent-run-undo-restorable-item"], [data-testid="agent-run-undo-skipped-item"]',
    );
    await expect(dialog.getByTestId("agent-run-undo-confirm")).toBeVisible();
    const fromRoom = await preview.allTextContents();
    expect(fromRoom).toHaveLength(3);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    history = await openHomeHistory(page);
    await novaRun.getByTestId("engine-moment-group-toggle").click();
    await novaRun.getByTestId("engine-moment-undo-run").click();
    await expect(dialog).toContainText("Undo changes from Nova");
    await expect(preview).toHaveText(fromRoom);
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
    await closeHistory(history);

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

// Saves text in the page's only workspace the way an editor save does.
async function saveFromWindow(page: Page, path: string, text: string): Promise<void> {
  await page.evaluate(
    async ({ path, text }) => {
      type Api = {
        getWorkspaceRegistry(): Promise<{ workspaces: Array<{ workspaceId: string }> }>;
        readWorkspaceText(input: {
          workspaceId: string;
          relativePath: string;
        }): Promise<{ contentHash: string }>;
        writeWorkspaceText(input: {
          workspaceId: string;
          relativePath: string;
          text: string;
          expectedContentHash: string;
        }): Promise<{ status: string }>;
      };
      const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
      const workspaceId = (await api.getWorkspaceRegistry()).workspaces[0]!.workspaceId;
      const read = await api.readWorkspaceText({ workspaceId, relativePath: path });
      const written = await api.writeWorkspaceText({
        workspaceId,
        relativePath: path,
        text,
        expectedContentHash: read.contentHash,
      });
      if (written.status !== "written") throw new Error(`Save of ${path}: ${written.status}`);
    },
    { path, text },
  );
}

// Creates a file in the page's only workspace the way a first drawing mark does.
async function createFromWindow(page: Page, path: string, text: string): Promise<void> {
  await page.evaluate(
    async ({ path, text }) => {
      type Api = {
        getWorkspaceRegistry(): Promise<{ workspaces: Array<{ workspaceId: string }> }>;
        createWorkspaceFile(input: {
          workspaceId: string;
          relativePath: string;
          initialText: string;
          exclusive: boolean;
        }): Promise<unknown>;
      };
      const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
      const workspaceId = (await api.getWorkspaceRegistry()).workspaces[0]!.workspaceId;
      await api.createWorkspaceFile({
        workspaceId,
        relativePath: path,
        initialText: text,
        exclusive: true,
      });
    },
    { path, text },
  );
}

// Pastes an image into the page's only workspace the way a page editor does.
async function pasteImageFromWindow(page: Page, path: string, bytes: number[]): Promise<void> {
  await page.evaluate(
    async ({ path, bytes }) => {
      type Api = {
        getWorkspaceRegistry(): Promise<{ workspaces: Array<{ workspaceId: string }> }>;
        writeWorkspaceAsset(input: {
          workspaceId: string;
          relativePath: string;
          bytes: Uint8Array;
        }): Promise<void>;
      };
      const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
      const workspaceId = (await api.getWorkspaceRegistry()).workspaces[0]!.workspaceId;
      await api.writeWorkspaceAsset({
        workspaceId,
        relativePath: path,
        bytes: new Uint8Array(bytes),
      });
    },
    { path, bytes },
  );
}

test("Undo run leaves out the person's own saves made just before and during the run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-own-saves-e2e");
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.txt", contents: "Initial plan\n" },
      { path: "notes/before.txt", contents: "Before, first\n" },
      { path: "notes/during.txt", contents: "During, first\n" },
    ]);
    const gate = join(temp.baseDir, "run-gate");
    await mkdir(gate, { recursive: true });
    await seedWritingAgent(temp, [{ path: "notes/plan.txt", content: "Nova plan update\n" }], gate);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    const recorded = async (path: string) =>
      (
        JSON.parse((await runDohcCli(temp, ["--json", "history", "list", path])).stdout) as {
          count: number;
        }
      ).count;
    await expect.poll(() => recorded(layout), { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => recorded("notes/during.txt"), { timeout: 60_000 }).toBeGreaterThan(0);

    // The person saves, then asks at once, before dohc has noticed the save on disk.
    await saveFromWindow(page, "notes/before.txt", "Before, the person's save\n");
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("update the plan");
    await composer.press("Enter");

    // While Nova is running, the person saves one file and starts a drawing.
    await expect.poll(() => existsSync(join(gate, "started")), { timeout: 60_000 }).toBe(true);
    await saveFromWindow(page, "notes/during.txt", "During, the person's save\n");
    await createFromWindow(page, "notes/sketch.excalidraw", EMPTY_SCENE);
    await pasteImageFromWindow(page, "notes/images/dot.png", PNG_SIGNATURE);
    await writeFile(join(gate, "go"), "");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);

    // An agent's plan of the run names only Nova's file.
    const details = await openRunDetails(page, reply);
    const runId = (await details.getByTestId("chats-run-id").textContent())!;
    const plan = JSON.parse(
      (await runDohcCli(temp, ["history", "agent-run-plan", runId, "--json"])).stdout,
    ) as PlanUndoAgentRunResult;
    const credited = [...plan.restorable, ...plan.skipped].map((item) => item.path).sort();
    expect(credited.filter((path) => path !== layout)).toEqual(["notes/plan.txt"]);

    // Undo run offers Nova's file and does not mention the person's.
    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    await expect(dialog).toContainText("Undo changes from Nova");
    await expect(dialog.getByTestId("agent-run-undo-restorable-item")).toHaveCount(1);
    await expect(
      dialog.locator(
        '[data-testid="agent-run-undo-restorable-item"][data-undo-path="notes/plan.txt"]',
      ),
    ).toBeVisible();
    for (const path of [
      "notes/before.txt",
      "notes/during.txt",
      "notes/sketch.excalidraw",
      "notes/images/dot.png",
    ]) {
      await expect(dialog.locator(`[data-skip-path="${path}"]`)).toHaveCount(0);
    }
    await dialog.getByTestId("agent-run-undo-confirm").click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Initial plan\n");
    expect(await readFile(join(temp.rootPath, "notes/before.txt"), "utf8")).toBe(
      "Before, the person's save\n",
    );
    expect(await readFile(join(temp.rootPath, "notes/during.txt"), "utf8")).toBe(
      "During, the person's save\n",
    );
    expect(existsSync(join(temp.rootPath, "notes/sketch.excalidraw"))).toBe(true);
    expect([...(await readFile(join(temp.rootPath, "notes/images/dot.png")))]).toEqual(
      PNG_SIGNATURE,
    );

    // History names the person, not Nova, for their own saves.
    const history = await openHomeHistory(page);
    const source = (path: string, nth: number) =>
      history
        .locator(`[data-testid="engine-moment-open"][data-moment-path="${path}"]`)
        .nth(nth)
        .getByTestId("engine-moment-source");
    // The newest row of Nova's file is the undo; the one under it is Nova's write.
    await expect(source("notes/plan.txt", 1)).toContainText("Nova");
    for (const path of [
      "notes/before.txt",
      "notes/during.txt",
      "notes/sketch.excalidraw",
      "notes/images/dot.png",
    ]) {
      await expect(source(path, 0)).toContainText("Sam");
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Writes a file through dohc's MCP server as an agent the person runs outside
// dohc: no run secret, and the name its MCP client gives.
async function writeThroughOutsideMcp(
  temp: TempWorkspace,
  clientName: string,
  path: string,
  content: string,
): Promise<void> {
  const {
    DOHC_RUN_SECRET: _secret,
    DOHC_RUN_ID: _run,
    DOHC_CHAT_THREAD: _thread,
    ...env
  } = process.env;
  const child = spawn(
    process.execPath,
    [mcpServer, "--workspace", temp.rootPath, "--home", temp.homeDir],
    {
      cwd: temp.rootPath,
      env: { ...env, DOHC_STATE_DIR: temp.homeDir, DOHC_TEST_HOME: temp.homeDir },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  try {
    const result = await new Promise<{ isError?: boolean; content?: unknown }>((done, fail) => {
      let buffer = "";
      child.on("exit", (code) => fail(new Error(`dohc-mcp exited early: ${code}`)));
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const message = JSON.parse(buffer.slice(0, end)) as {
            id?: number;
            result?: { isError?: boolean; content?: unknown };
            error?: unknown;
          };
          buffer = buffer.slice(end + 1);
          if (message.id === 1) {
            send({ method: "notifications/initialized" });
            send({
              id: 2,
              method: "tools/call",
              params: { name: "dohc_write_file", arguments: { path, content } },
            });
          } else if (message.id === 2) {
            if (message.error) fail(new Error(JSON.stringify(message.error)));
            else done(message.result ?? {});
          }
        }
      });
      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: clientName, version: "0" },
        },
      });
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  } finally {
    // The bin starts the server as its own process, which shares this stdin and
    // ends with it. Killing only the bin would leave the server in the folder.
    child.removeAllListeners("exit");
    const exited = new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) done();
      else child.once("exit", () => done());
    });
    child.stdin.end();
    const stopped = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((done) => setTimeout(() => done(false), 10_000)),
    ]);
    if (!stopped) child.kill();
  }
}

test("Undo run leaves out what an agent you run outside dohc saves during a Room's run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const outside = ["notes/outside-one.md", "notes/outside-two.md", "notes/outside.txt"];
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-outside-agent-e2e");
    await writeWorkspaceFiles(temp, [{ path: "notes/plan.txt", contents: "Initial plan\n" }]);
    const gate = join(temp.baseDir, "run-gate");
    await mkdir(gate, { recursive: true });
    await seedWritingAgent(temp, [{ path: "notes/plan.txt", content: "Nova plan update\n" }], gate);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    const recorded = async (path: string) =>
      (
        JSON.parse((await runDohcCli(temp, ["--json", "history", "list", path])).stdout) as {
          count: number;
        }
      ).count;
    await expect.poll(() => recorded(layout), { timeout: 60_000 }).toBeGreaterThan(0);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("update the plan");
    await composer.press("Enter");

    // While Nova is running, another agent saves through the CLI and through MCP.
    await expect.poll(() => existsSync(join(gate, "started")), { timeout: 60_000 }).toBe(true);
    for (const path of outside.slice(0, 2)) {
      await runDohcCli(temp, [
        "document",
        "create",
        path,
        "--text",
        "From Helper",
        "--agent",
        "Helper",
      ]);
    }
    await writeThroughOutsideMcp(temp, "Scout", outside[2]!, "From Scout\n");
    for (const path of outside) {
      await expect.poll(() => recorded(path), { timeout: 60_000 }).toBeGreaterThan(0);
    }
    await writeFile(join(gate, "go"), "");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);

    let history = await openHomeHistory(page);
    await shot(page, "outside-agent-history");
    await closeHistory(history);
    const details = await openRunDetails(page, reply);
    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    await expect(dialog).toContainText("Undo changes from Nova");
    await expect(dialog.getByTestId("agent-run-undo-confirm")).toBeVisible();
    await shot(page, "outside-agent-undo-dialog");

    // The run's plan, from an agent's CLI and the window alike, names only Nova's file.
    const runId = (await details.getByTestId("chats-run-id").textContent())!;
    const plan = JSON.parse(
      (await runDohcCli(temp, ["history", "agent-run-plan", runId, "--json"])).stdout,
    ) as PlanUndoAgentRunResult;
    const credited = [...plan.restorable, ...plan.skipped].map((item) => item.path).sort();
    expect(credited.filter((path) => path !== layout)).toEqual(["notes/plan.txt"]);
    await expect(dialog.getByTestId("agent-run-undo-restorable-item")).toHaveCount(1);
    for (const path of outside) {
      await expect(
        dialog.locator(`[data-undo-path="${path}"], [data-skip-path="${path}"]`),
      ).toHaveCount(0);
    }
    await dialog.getByTestId("agent-run-undo-confirm").click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Initial plan\n");
    for (const path of outside) expect(existsSync(join(temp.rootPath, path))).toBe(true);
    expect(await readFile(join(temp.rootPath, outside[2]!), "utf8")).toBe("From Scout\n");

    // History keeps the other agent's saves as its own, in no run.
    for (const path of outside) {
      const { changes } = JSON.parse(
        (await runDohcCli(temp, ["--json", "history", "list", path])).stdout,
      ) as { changes: Array<{ authors?: Array<{ kind: string; agentRunId?: string }> }> };
      expect(changes.length).toBeGreaterThan(0);
      for (const { authors } of changes) {
        expect(authors).toEqual([expect.objectContaining({ kind: "agent" })]);
        expect(authors![0]!.agentRunId).toBeUndefined();
      }
    }
    history = await openHomeHistory(page);
    // Each file's oldest row is the save that made it.
    const source = (path: string) =>
      history
        .locator(`[data-testid="engine-moment-open"][data-moment-path="${path}"]`)
        .last()
        .getByTestId("engine-moment-source");
    for (const path of outside.slice(0, 2)) await expect(source(path)).toContainText("Helper");
    await expect(source(outside[2]!)).toContainText("Scout");
    await shot(page, "outside-agent-history-after");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Imports files into the page's only workspace the way a drop does, and answers what landed.
async function importFromWindow(
  page: Page,
  droppedPaths: string[],
  targetDir: string,
): Promise<string[]> {
  return await page.evaluate(
    async ({ droppedPaths, targetDir }) => {
      type Api = {
        getWorkspaceRegistry(): Promise<{ workspaces: Array<{ workspaceId: string }> }>;
        importWorkspaceFiles(input: {
          workspaceId: string;
          droppedPaths: string[];
          targetDir: string;
        }): Promise<{ imported: string[] }>;
      };
      const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
      const workspaceId = (await api.getWorkspaceRegistry()).workspaces[0]!.workspaceId;
      return (await api.importWorkspaceFiles({ workspaceId, droppedPaths, targetDir })).imported;
    },
    { droppedPaths, targetDir },
  );
}

test("Undo run leaves out files the person imports during the run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-import-e2e");
    await writeWorkspaceFiles(temp, [{ path: "notes/plan.txt", contents: "Initial plan\n" }]);
    const outside = join(temp.baseDir, "outside");
    await mkdir(join(outside, "photos"), { recursive: true });
    await writeFile(join(outside, "trip.txt"), "Trip notes\n");
    await writeFile(join(outside, "photos", "dot.png"), Buffer.from(PNG_SIGNATURE));
    const gate = join(temp.baseDir, "run-gate");
    await mkdir(gate, { recursive: true });
    await seedWritingAgent(temp, [{ path: "notes/plan.txt", content: "Nova plan update\n" }], gate);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    const recorded = async (path: string) =>
      (
        JSON.parse((await runDohcCli(temp, ["--json", "history", "list", path])).stdout) as {
          count: number;
        }
      ).count;
    await expect.poll(() => recorded(layout), { timeout: 60_000 }).toBeGreaterThan(0);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("update the plan");
    await composer.press("Enter");

    // While Nova is running, the person drops a file and a folder into notes.
    await expect.poll(() => existsSync(join(gate, "started")), { timeout: 60_000 }).toBe(true);
    const imported = await importFromWindow(
      page,
      [join(outside, "trip.txt"), join(outside, "photos")],
      "notes",
    );
    expect(imported.sort()).toEqual(["notes/photos/dot.png", "notes/trip.txt"]);
    for (const path of imported) {
      await expect.poll(() => recorded(path), { timeout: 60_000 }).toBeGreaterThan(0);
    }
    await writeFile(join(gate, "go"), "");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);

    // The run holds only Nova's file.
    const details = await openRunDetails(page, reply);
    const runId = (await details.getByTestId("chats-run-id").textContent())!;
    const plan = JSON.parse(
      (await runDohcCli(temp, ["history", "agent-run-plan", runId, "--json"])).stdout,
    ) as PlanUndoAgentRunResult;
    const credited = [...plan.restorable, ...plan.skipped].map((item) => item.path).sort();
    expect(credited.filter((path) => path !== layout)).toEqual(["notes/plan.txt"]);

    // History names the person for what they imported.
    const history = await openHomeHistory(page);
    for (const path of imported) {
      await expect(
        history
          .locator(`[data-testid="engine-moment-open"][data-moment-path="${path}"]`)
          .first()
          .getByTestId("engine-moment-source"),
      ).toContainText("Sam");
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Undo run leaves out a Collection the person makes during the run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-collection-e2e");
    await writeWorkspaceFiles(temp, [{ path: "notes/plan.txt", contents: "Initial plan\n" }]);
    const gate = join(temp.baseDir, "run-gate");
    await mkdir(gate, { recursive: true });
    await seedWritingAgent(temp, [{ path: "notes/plan.txt", content: "Nova plan update\n" }], gate);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    const recorded = async (path: string) =>
      (
        JSON.parse((await runDohcCli(temp, ["--json", "history", "list", path])).stdout) as {
          count: number;
        }
      ).count;
    await expect.poll(() => recorded(layout), { timeout: 60_000 }).toBeGreaterThan(0);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("update the plan");
    await composer.press("Enter");

    // While Nova is running, the person makes a Collection, as New Collection does.
    await expect.poll(() => existsSync(join(gate, "started")), { timeout: 60_000 }).toBe(true);
    const guests = datasetDefinitionFromDrafts({
      name: "Guests",
      schemaPath: "Guests/schema.sql",
      operationsPath: "Guests/operations.js",
      fields: [{ name: "Name", type: "text", required: false, unique: false }],
    });
    await page.evaluate(
      async (request) => {
        type Api = {
          getWorkspaceRegistry(): Promise<{ workspaces: Array<{ workspaceId: string }> }>;
          dataset(input: unknown): Promise<unknown>;
          keepCollectionsHere(input: { workspaceId: string }): Promise<{ kept: boolean }>;
        };
        const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
        const workspaceId = (await api.getWorkspaceRegistry()).workspaces[0]!.workspaceId;
        await api.keepCollectionsHere({ workspaceId });
        return await api.dataset({ workspaceId, action: "create", ...JSON.parse(request) });
      },
      JSON.stringify({ definition: guests }),
    );
    const made = (await readdir(join(temp.rootPath, "Guests"))).map((name) => `Guests/${name}`);
    expect(made).toContain("Guests/dataset.json");
    for (const path of made) {
      await expect.poll(() => recorded(path), { timeout: 60_000 }).toBeGreaterThan(0);
    }
    await writeFile(join(gate, "go"), "");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);

    // The run holds only Nova's file.
    const details = await openRunDetails(page, reply);
    const runId = (await details.getByTestId("chats-run-id").textContent())!;
    const plan = JSON.parse(
      (await runDohcCli(temp, ["history", "agent-run-plan", runId, "--json"])).stdout,
    ) as PlanUndoAgentRunResult;
    const credited = [...plan.restorable, ...plan.skipped].map((item) => item.path).sort();
    expect(credited.filter((path) => path !== layout)).toEqual(["notes/plan.txt"]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Undo run takes a widget Nova placed back off the canvas and keeps its page", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-run-undo-canvas-e2e");
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.txt", contents: "Initial plan\n" },
      { path: "notes/brief.md", contents: "# Brief\n\nKit, one spot open.\n" },
    ]);
    await seedWritingAgent(temp, [
      { path: "notes/plan.txt", content: "Nova plan update\n" },
      { place: "notes/brief.md" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    await waitForCliEndpoint(temp.homeDir);
    const layout = await canvasLayoutPath(temp);
    await expect
      .poll(
        async () =>
          (
            JSON.parse((await runDohcCli(temp, ["--json", "history", "list", layout])).stdout) as {
              count: number;
            }
          ).count,
        { timeout: 60_000 },
      )
      .toBeGreaterThan(0);
    const readLayout = async () =>
      JSON.parse(await readFile(join(temp.rootPath, layout), "utf8")) as {
        title: string;
        cards: unknown[];
      };
    const { title, cards } = await readLayout();

    const reply = await askAndWaitForRun(room, "put the brief on the canvas");
    await expect.poll(async () => (await readLayout()).cards.length).toBe(cards.length + 1);

    // Undo run lists the canvas by its name and puts its layout back.
    const details = await openRunDetails(page, reply);
    await details.getByTestId("chats-run-undo").click();
    const dialog = page.getByTestId("agent-run-undo-dialog");
    const canvasRow = dialog.locator(
      `[data-testid="agent-run-undo-restorable-item"][data-undo-path="${layout}"]`,
    );
    await expect(canvasRow).toContainText(title);
    await expect(canvasRow).toContainText("Restore earlier layout");
    const confirm = dialog.getByTestId("agent-run-undo-confirm");
    await expect(confirm).toHaveText("Undo 2 files");
    await shot(page, "undo-dialog-canvas");
    await confirm.click();
    await expect(dialog).toBeHidden();

    await expect.poll(async () => (await readLayout()).cards).toEqual(cards);
    await expect
      .poll(async () => readFile(join(temp.rootPath, "notes/plan.txt"), "utf8"))
      .toBe("Initial plan\n");
    expect(await readFile(join(temp.rootPath, "notes/brief.md"), "utf8")).toBe(
      "# Brief\n\nKit, one spot open.\n",
    );
    await shot(page, "undo-canvas-after");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
