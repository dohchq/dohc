import { expect, test, type Dialog, type Locator, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import {
  CLI_PROTOCOL_VERSION,
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliVerb,
} from "@dohc/cli/protocol";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { startFakeT3Code } from "../src/testing/fakeT3Code";
import { askInRoom, openAgentRoom } from "./helpers/agentTools";
import { createRecord } from "./helpers/dataCollection";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  seedWorkspaceManifest,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

// Each test tries to make the light around a widget miss an agent's work, or
// stay on after it. The window records every light it draws, so a short one
// counts however slowly the test looks.

const GARDEN = "<!doctype html>\n<title>Garden</title>\n";

type Seen = { id: string; on: boolean }[];
type Recording = Window & { dohcLights?: Seen };

async function recordLights(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: Seen = ((window as Recording).dohcLights = []);
    const look = () => {
      const lit = new Set<string>();
      for (const light of document.querySelectorAll(".cv-light"))
        lit.add(light.closest<HTMLElement>(".cv-card")!.dataset.cvId!);
      for (const light of seen) if (light.on && !lit.delete(light.id)) light.on = false;
      for (const id of lit) seen.push({ id, on: true });
    };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
    look();
  });
}
const idOf = async (card: Locator) => (await card.getAttribute("data-cv-id"))!;
/** How many times this widget has been lit since the recording began. */
const timesLit = (page: Page, id: string) =>
  page.evaluate(
    (id) => (window as Recording).dohcLights!.filter((light) => light.id === id).length,
    id,
  );
const roomCard = (page: Page) =>
  page
    .locator("[data-current-canvas] .cv-card")
    .filter({ has: page.locator("[data-canvas-room]") });
const lightOf = (page: Page, id: string) => page.locator(`[data-cv-id="${id}"] .cv-light`);
/** Says whether the window has focus, whatever else is open on this computer. */
const sayFocus = ({ app }: LaunchedDesktopApp, event: "focus" | "blur") =>
  app.evaluate(
    ({ BrowserWindow }, name) => void BrowserWindow.getAllWindows()[0]!.emit(name),
    event,
  );
/** Starts the window again, even with a last change still saving, which holds an ordinary reload. */
async function restartWindow({ app, page }: LaunchedDesktopApp): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.once("will-prevent-unload", (event) =>
      event.preventDefault(),
    );
  });
  // Once that change is saved, dohc closes the window it held.
  await page.evaluate(() => {
    window.close = () => {};
  });
  // Electron has answered by now, so Playwright has nothing left to accept.
  const leave = (dialog: Dialog) => void dialog.accept().catch(() => {});
  page.on("dialog", leave);
  await page.reload();
  page.off("dialog", leave);
}
/** How the light's turn stands, and what else moves on its ring. */
const turnOf = (light: Locator) =>
  light.evaluate(async (ring) => {
    const turn = ring
      .firstElementChild!.getAnimations({ subtree: true })
      .find((motion) => (motion as CSSAnimation).animationName === "cv-light-turn")!;
    // A pause that has not taken hold yet has no final time.
    await turn.ready;
    return {
      state: turn.playState,
      at: Number(turn.currentTime),
      ringMotions: ring.getAnimations().length,
      opacity: getComputedStyle(ring).opacity,
    };
  });

/** Asks as an agent's dohc tool does. */
async function cli<Verb extends CliVerb>(
  temp: TempWorkspace,
  verb: Verb,
  args: Record<string, unknown>,
): Promise<CliResultByVerb[Verb]> {
  const request = {
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb,
    args: { cwd: temp.rootPath, actor: "agent", ...args },
  } as unknown as Extract<CliRequestWithoutToken, { verb: Verb }>;
  return await sendCliRequest<Verb>(request, { stateDir: temp.homeDir });
}

async function seedRunner(temp: TempWorkspace, mode: string, ...args: string[]): Promise<void> {
  const runner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
  const settings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    agents: {
      default: {
        name: "Nova",
        hue: "olive",
        launch: { command: [`node "${runner}" ${mode}`, ...args.map((a) => `"${a}"`)].join(" ") },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 5,
      },
    },
  };
  await writeFile(join(temp.homeDir, USER_SETTINGS_FILE), JSON.stringify(settings));
}

const otherTab = (page: Page) => page.locator(".cv-tabs button:not([aria-current])").first();

test("an agent's change lights every kind of widget that shows it, and a person's lights none", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const workspaceId = "agent-light-changes-e2e";
    await seedWorkspaceManifest(temp, workspaceId);
    const scene = { type: "excalidraw", version: 2, source: "dohc", elements: [], files: {} };
    await writeWorkspaceFiles(temp, [
      { path: "Plan.md", contents: "# Plan\n\nBuy tea.\n" },
      { path: "Mine.md", contents: "# Mine\n\nMy own words.\n" },
      { path: "Sketch.excalidraw", contents: JSON.stringify({ ...scene, appState: {} }) },
      { path: "garden/index.html", contents: GARDEN },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await waitForCliEndpoint(temp.homeDir);
    await createCanvas(page);
    const plan = await idOf(await placeCanvasFile(page, "Plan.md"));
    const mine = await idOf(await placeCanvasFile(page, "Mine.md"));
    const sketch = await idOf(await placeCanvasFile(page, "Sketch.excalidraw"));
    const garden = await idOf(await placeCanvasApp(page, "garden"));
    // This home's first list asks whether this computer may keep it.
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("button", { name: "Table", exact: true }).click();
    await picker.getByRole("button", { name: "Use this computer", exact: true }).click();
    await expect(picker.getByRole("button", { name: "New table", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    const list = await createCanvasList(page, "Sales");
    const sales = await idOf(list);

    await recordLights(page);
    // The person's own work comes first, so its light would have shown by the end.
    await createRecord(list, "Tea");
    await page.keyboard.press("Escape");
    await writeWorkspaceFiles(temp, [{ path: "Mine.md", contents: "# Mine\n\nStill my words.\n" }]);
    await expect(page.locator(`[data-cv-id="${mine}"]`)).toContainText("Still my words.");

    const invoke = async (name: string) => {
      const datasetPath = "Sales/dataset.json";
      const { dataset } = (await cli(temp, "dataset", {
        request: { action: "describe", workspaceId, datasetPath },
      })) as unknown as {
        dataset: {
          revision: number;
          revisionSha256: string;
          tables: { fields: { fieldId: string; name: string }[] }[];
          operations: { operationId: string; name: string }[];
        };
      };
      const field = dataset.tables[0]!.fields.find((entry) => entry.name === "Name")!;
      return cli(temp, "dataset", {
        request: {
          action: "invoke",
          workspaceId,
          datasetPath,
          revision: dataset.revision,
          revisionSha256: dataset.revisionSha256,
          operationId: dataset.operations.find((entry) => entry.name === "records.create")!
            .operationId,
          input: { values: { [field.fieldId]: name } },
          idempotencyKey: `light-${name}`,
        },
      });
    };
    // All at once, so no change can hide behind another.
    const results = await Promise.all([
      cli(temp, "documentEdit", { path: "Plan.md", find: "Buy tea.", replacement: "Buy cake." }),
      cli(temp, "drawingEdit", {
        path: "Sketch.excalidraw",
        add: [{ type: "rectangle", x: 0, y: 0, width: 80, height: 60 }],
      }),
      cli(temp, "fileWrite", {
        requestId: randomUUID(),
        files: [
          {
            path: "garden/index.html",
            contentBase64: Buffer.from(GARDEN + "Hi\n").toString("base64"),
            expectedSha256: createHash("sha256").update(GARDEN).digest("hex"),
          },
        ],
      }),
      invoke("Cake"),
    ]);
    for (const result of results.slice(0, 3)) expect(result).toMatchObject({ ok: true });

    for (const [kind, id] of Object.entries({ plan, sketch, garden, sales }))
      await expect.poll(() => timesLit(page, id), { message: kind, timeout: 15_000 }).toBe(1);
    expect(await timesLit(page, mine)).toBe(0);
    // Nothing stays lit once the work is over.
    await expect(page.locator(".cv-light")).toHaveCount(0, { timeout: 15_000 });
    expect(await timesLit(page, mine)).toBe(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a Room is lit for as long as its agent's run lives, whatever the window does", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-light-room-e2e");
    const held = join(temp.baseDir, "held-run.json");
    await seedRunner(temp, "hold", held);
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    const room = await openAgentRoom(page);
    const id = await idOf(roomCard(page));
    const light = lightOf(page, id);
    await expect(light).toHaveCount(0);

    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("keep working");
    await composer.press("Enter");
    await expect(light).toHaveCount(1);

    // Out of focus the light holds still where it is, as bright as before, and
    // goes on from there. It neither starts again nor ends.
    await recordLights(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await sayFocus(desktop, "focus");
    const state = async () => (await turnOf(light)).state;
    await expect
      .poll(() => turnOf(light), { timeout: 35_000 })
      .toMatchObject({ state: "running", opacity: "0.8", ringMotions: 0 });
    await sayFocus(desktop, "blur");
    await expect.poll(state).toBe("paused");
    const still = await turnOf(light);
    expect(still).toMatchObject({ opacity: "0.8", ringMotions: 0 });
    await page.waitForTimeout(300);
    expect(await turnOf(light)).toEqual(still);
    await sayFocus(desktop, "focus");
    await expect.poll(state, { timeout: 35_000 }).toBe("running");
    const moving = await turnOf(light);
    expect(moving).toMatchObject({ opacity: "0.8", ringMotions: 0 });
    expect(moving.at).toBeGreaterThanOrEqual(still.at);
    expect(await timesLit(page, id)).toBe(1);

    // Another canvas shows nothing, and coming back finds the light on.
    await createCanvas(page);
    await expect(page.locator("[data-current-canvas] .cv-light")).toHaveCount(0);
    await otherTab(page).click();
    await expect(light).toHaveCount(1);

    // A hidden window comes back to it.
    const show = (shown: boolean) =>
      app.evaluate(({ BrowserWindow }, shown) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        if (shown) window.show();
        else window.hide();
      }, shown);
    await show(false);
    await show(true);
    await expect(light).toHaveCount(1);

    // The window starting again in the middle of the run finds it too.
    await restartWindow(desktop);
    await waitForWorkspaceReady(page);
    await expect(light).toHaveCount(1, { timeout: 15_000 });

    // The agent dies. Nothing sticks.
    await expect.poll(() => readFile(held, "utf8").catch(() => "")).toContain("runner");
    process.kill((JSON.parse(await readFile(held, "utf8")) as { runner: number }).runner);
    await expect(light).toHaveCount(0, { timeout: 15_000 });

    // The person stops the next one.
    await askInRoom(room);
    await composer.fill("try again");
    await composer.press("Enter");
    await expect(light).toHaveCount(1);
    await room.getByTestId("chats-lane-stop-agent-run").click();
    await expect(light).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

for (const { mode, name } of [
  { mode: "report", name: "answers at once" },
  { mode: "silent-fail", name: "fails at once" },
])
  test(`a Room whose agent ${name} is still lit, once`, async () => {
    test.setTimeout(180_000);
    const temp = await createTempWorkspace();
    let desktop: LaunchedDesktopApp | null = null;
    try {
      await seedWorkspaceManifest(temp, `agent-light-${mode}-e2e`);
      await seedRunner(temp, mode);
      desktop = await launchDesktopApp({ workspace: temp });
      const { page } = desktop;
      await openWorkspaceFromFirstRun(page, temp);
      const room = await openAgentRoom(page);
      const id = await idOf(roomCard(page));
      await recordLights(page);
      const composer = room.getByTestId("chats-lane-composer");
      await composer.fill("a quick one");
      await composer.press("Enter");
      await expect.poll(() => timesLit(page, id), { timeout: 20_000 }).toBe(1);
      await expect(lightOf(page, id)).toHaveCount(0, { timeout: 20_000 });
      expect(await timesLit(page, id)).toBe(1);
    } finally {
      await cleanupDesktopWorkspace(desktop, temp);
    }
  });

test("a thread is lit while it or its subagent works, and goes dark when T3 Code is lost", async () => {
  test.skip(process.platform !== "win32", "Uses the Windows test profile’s encrypted storage.");
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  const t3 = await startFakeT3Code();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const folder = join(temp.homeDir, ".t3", "userdata");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "server-runtime.json"), JSON.stringify({ origin: t3.origin }));
    const row = (threadId: string, more: object = {}) => ({
      threadId,
      title: "Review the launch",
      projectId: "shop",
      model: "Codex",
      activeRunId: null,
      latestRunId: null as string | null,
      archived: false,
      settled: false,
      pendingRequestCount: 0,
      status: "idle",
      updatedAt: new Date().toISOString(),
      ...more,
    });
    const thread = row("design");
    const child = row("research", {
      title: "Check shipping",
      parentThreadId: "design",
      relationshipToParent: "subagent",
    });
    const set = (which: typeof thread, status: string, latestRunId: string) =>
      Object.assign(which, { status, latestRunId, updatedAt: new Date().toISOString() });
    const runsOf = ({ status, latestRunId, updatedAt }: typeof thread) =>
      latestRunId === null
        ? []
        : [
            {
              runId: latestRunId,
              status,
              requestedAt: updatedAt,
              startedAt: updatedAt,
              completedAt: status === "running" ? null : updatedAt,
            },
          ];
    t3.tools.t3_project_list = () => ({
      projects: [{ id: "shop", title: "Shop" }],
      nextCursor: null,
    });
    t3.tools.orchestrator_capabilities = () => ({
      providers: [
        {
          providerInstanceId: "codex",
          displayName: "Codex",
          constraints: [],
          models: [{ id: "test", label: "Test model", options: [] }],
        },
      ],
    });
    t3.tools.t3_thread_list = ({ statuses }) => ({
      threads: [thread, child]
        .filter(({ settled }) => !settled)
        .filter(({ status }) => !statuses || (statuses as string[]).includes(status))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      nextCursor: null,
    });
    t3.tools.t3_thread_launch = () => ({ threadId: "design" });
    t3.tools.t3_thread_read = ({ threadId }) => ({
      thread: threadId === "design" ? thread : child,
      recentRuns: runsOf(threadId === "design" ? thread : child),
      items: [],
    });
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await page.getByRole("button", { name: "New canvas", exact: true }).first().click();
    const welcome = page.locator("[data-current-canvas] .cv-welcome");
    await expect(welcome.getByRole("button", { name: "New thread" })).toBeVisible();
    const token = await app.evaluate(({ safeStorage }) =>
      safeStorage.encryptString("token-1").toString("base64"),
    );
    await writeFile(
      join(temp.homeDir, "dohc-t3-code.json"),
      JSON.stringify({
        version: 2,
        origin: t3.origin,
        expiresAtMs: Date.now() + 3_600_000,
        token,
        access: null,
      }),
    );
    await welcome.getByRole("button", { name: "New thread" }).click();
    await page.getByTestId("t3-code-model").selectOption({ label: "Test model" });
    await page.getByLabel("First message").fill(thread.title);
    await page.getByRole("button", { name: "Start thread" }).click();
    const card = page.locator("[data-current-canvas] .cv-card").first();
    await expect(card).toBeVisible();
    const id = await idOf(card);
    const light = lightOf(page, id);
    await recordLights(page);
    // Two reads: one that says what was already so, and one that could see a change.
    const reads = () => t3.calls.filter(({ tool }) => tool === "t3_thread_list").length;
    const settle = async () => {
      const before = reads();
      await expect.poll(reads, { timeout: 30_000 }).toBeGreaterThan(before + 3);
    };
    await settle();
    expect(await timesLit(page, id)).toBe(0);

    await test.step("its own run, seen from start to end", async () => {
      set(thread, "running", "run-1");
      await expect(light).toHaveCount(1, { timeout: 12_000 });
      set(thread, "completed", "run-1");
      await expect(light).toHaveCount(0, { timeout: 15_000 });
    });
    await test.step("a run that began and ended between two reads", async () => {
      const before = await timesLit(page, id);
      set(thread, "completed", "run-2");
      await expect.poll(() => timesLit(page, id), { timeout: 15_000 }).toBe(before + 1);
      await expect(light).toHaveCount(0, { timeout: 15_000 });
    });
    await test.step("its subagent's run", async () => {
      set(child, "running", "run-3");
      await expect(light).toHaveCount(1, { timeout: 12_000 });
    });
    await test.step("the window starts again in the middle", async () => {
      await restartWindow(desktop!);
      await waitForWorkspaceReady(page);
      await expect(light).toHaveCount(1, { timeout: 15_000 });
    });
    await test.step("T3 Code stops answering, then answers again", async () => {
      t3.refusals.t3_thread_list = "Not now.";
      await expect(light).toHaveCount(0, { timeout: 20_000 });
      delete t3.refusals.t3_thread_list;
      await expect(light).toHaveCount(1, { timeout: 20_000 });
      set(child, "failed", "run-3");
      await expect(light).toHaveCount(0, { timeout: 15_000 });
    });
    await test.step("a subagent that leaves T3 Code's lists as it ends", async () => {
      set(child, "running", "run-4");
      await expect(light).toHaveCount(1, { timeout: 12_000 });
      set(child, "completed", "run-4");
      child.settled = true;
      await expect(light).toHaveCount(0, { timeout: 15_000 });
    });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
    await t3.close();
  }
});

test("a web page is lit from an agent opening it until the person takes it back", async () => {
  test.setTimeout(180_000);
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Shop</title><button>Buy</button>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const workspaceId = "agent-light-page-e2e";
    await seedWorkspaceManifest(temp, workspaceId);
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const canvasId = await page
      .locator("[data-current-canvas]")
      .getAttribute("data-current-canvas");
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    const placementId = await app.evaluate(
      async (_electron, input) => {
        const { dohcBrowserAutomation: driver } = globalThis as unknown as {
          dohcBrowserAutomation: { open(input: unknown): Promise<{ placementId: string }> };
        };
        return (await driver.open(input)).placementId;
      },
      { workspaceId, agentId: "agent-1", canvasId, url },
    );
    const card = page.locator(`[data-cv-id="${placementId}"]`);
    await expect(card.getByText("Agent in control")).toBeVisible();
    await expect(lightOf(page, placementId)).toHaveCount(1);
    // The person clicks into the page, which takes control back.
    await cameraStill(page);
    await sayFocus(desktop, "focus");
    const view = (await card.getByTestId("browser-view-webview").boundingBox())!;
    await page.mouse.click(view.x + view.width / 2, view.y + view.height / 2);
    await expect(card.getByText("Agent in control")).toBeHidden();
    await expect(lightOf(page, placementId)).toHaveCount(0);
    // Focus inside the page is still focus in this window, so lights go on moving.
    await expect(card.getByTestId("browser-view-webview")).toBeFocused();
    await expect(page.locator("html[data-window-inactive]")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
    site.close();
  }
});
