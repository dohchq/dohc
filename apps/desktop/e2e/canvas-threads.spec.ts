import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startFakeT3Code } from "../src/testing/fakeT3Code";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("canvas threads stay on this device and send directly to T3 Code", async () => {
  test.skip(process.platform !== "win32", "Uses the Windows test profile’s encrypted storage.");
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const t3 = await startFakeT3Code();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | undefined;
  try {
    const folder = join(workspace.homeDir, ".t3", "userdata");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "server-runtime.json"), JSON.stringify({ origin: t3.origin }));
    const thread = {
      threadId: "design",
      title: "Review the launch",
      projectId: "shop",
      model: "Codex",
      activeRunId: null,
      archived: false,
      settled: false,
      pendingRequestCount: 0,
      status: "idle",
      updatedAt: "2026-12-21T12:00:00Z",
    };
    const child = {
      ...thread,
      threadId: "research",
      title: "Check shipping",
      parentThreadId: "design",
      relationshipToParent: "subagent",
      pendingRequestCount: 1,
      status: "waiting",
    };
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
          models: [
            {
              id: "test",
              label: "Test model",
              options: [{ id: "reasoningEffort", values: ["low", "high"] }],
            },
          ],
        },
      ],
    });
    t3.tools.t3_thread_list = () => ({ threads: [thread, child], nextCursor: null });
    t3.tools.t3_pending_request = ({ action }) => {
      if (action === "list") return { requestIds: ["shipping"] };
      if (action === "read")
        return {
          requestId: "shipping",
          questions: [{ id: "where", header: "Shipping", question: "Which country?", options: [] }],
        };
      child.pendingRequestCount = 0;
      child.status = "idle";
      return { status: "answered" };
    };
    let launch!: () => void;
    const release = new Promise<void>((resolve) => {
      launch = resolve;
    });
    t3.tools.t3_thread_launch = async () => {
      await release;
      return { threadId: "design" };
    };
    t3.tools.t3_thread_read = ({ threadId, view }) => ({
      thread: threadId === "design" ? thread : child,
      recentRuns: [],
      items:
        view === "messages"
          ? [
              {
                itemId: "1",
                position: 1,
                createdBy: "agent",
                text:
                  threadId === "design"
                    ? "The shop is ready for review."
                    : "Shipping costs checked.",
                textTruncated: false,
              },
            ]
          : [],
    });
    t3.tools.t3_thread_send = () => ({ runId: "run" });
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await page.getByRole("button", { name: "Open an existing folder" }).click();
    await page.getByRole("button", { name: "New canvas" }).click();
    const welcome = page.locator("[data-current-canvas] .cv-welcome");
    await expect(welcome.getByRole("button", { name: "New thread" })).toBeVisible();
    const token = await app.evaluate(({ safeStorage }) =>
      safeStorage.encryptString("token-1").toString("base64"),
    );
    await writeFile(
      join(workspace.homeDir, "dohc-t3-code.json"),
      JSON.stringify({
        version: 2,
        origin: t3.origin,
        expiresAtMs: Date.now() + 3600000,
        token,
        access: null,
      }),
    );
    const shots = process.env.UI_AUDIT_SHOT_DIR;
    if (shots) await page.screenshot({ path: join(shots, "blank.png") });
    const id = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    await welcome.getByRole("button", { name: "New thread" }).click();
    await page.getByTestId("t3-code-model").selectOption({ label: "Test model" });
    await page.getByLabel("Effort").selectOption("high");
    await page.getByLabel("First message").fill(thread.title);
    if (shots) await page.screenshot({ path: join(shots, "start.png") });
    await page.getByRole("button", { name: "Start thread" }).click();
    try {
      await expect(page.getByRole("button", { name: "Connecting…" })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }),
      ).toBeDisabled();
    } finally {
      launch();
    }
    await expect(page.getByText("The shop is ready for review.")).toBeVisible();
    expect(t3.calls.find((c) => c.tool === "t3_thread_launch")?.args).toMatchObject({
      title: thread.title,
      message: thread.title,
      projectId: "shop",
      modelSelection: { instanceId: "codex", model: "test", options: { reasoningEffort: "high" } },
    });
    // A child that waits on the person shows without opening a menu.
    await page.getByRole("button", { name: "Check shipping · Needs you" }).click();
    await expect(page.getByText("Shipping costs checked.")).toBeVisible();
    await page.getByRole("button", { name: "Answer question" }).click();
    const dialog = page.getByTestId("agent-thread-answer-dialog");
    await dialog.getByRole("textbox").fill("Singapore");
    await dialog.getByTestId("agent-thread-answer-submit").click();
    await expect(dialog).toHaveCount(0);
    expect(t3.calls.find((c) => c.args.action === "respond")?.args).toMatchObject({
      threadId: "research",
      requestId: "shipping",
      answers: { where: "Singapore" },
    });
    await page.getByLabel("Message Check shipping").fill("How much?");
    await page.getByRole("button", { name: "Send to thread" }).click();
    await expect
      .poll(() => t3.calls.filter((c) => c.tool === "t3_thread_send").map((c) => c.args))
      .toEqual([
        {
          message: "How much?",
          mode: "auto",
          threadId: "research",
          clientRequestId: expect.any(String),
        },
      ]);
    await page.getByRole("button", { name: "Main thread" }).click();
    const card = page.locator(".cv-card", { hasText: "The shop is ready for review." });
    await expect(card).toBeVisible();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Add to canvas" })
      .getByRole("button", { name: "Room", exact: true })
      .click();
    await expect(page.getByTestId("chats-lane-composer")).toBeFocused();
    if (shots) await page.screenshot({ path: join(shots, "room-threads.png") });
    await card.getByRole("button", { name: "Widget settings" }).click();
    await page.getByRole("menuitem", { name: "How to share" }).click();
    await expect(page.getByText(/one guest in one browser/)).toBeVisible();
    if (shots) await page.screenshot({ path: join(shots, "guest.png") });
    await desktop.close();
    desktop = undefined;
    const local = await readFile(join(workspace.homeDir, "canvas-threads.json"), "utf8");
    expect(local).toContain(thread.title);
    expect(local).not.toContain("How much?");
    const marker = await readFile(
      join(workspace.rootPath, "canvas-" + id, "canvas.dohc.json"),
      "utf8",
    );
    expect(marker).not.toContain(thread.title);
    expect(JSON.parse(marker).cards).toHaveLength(1);
    desktop = await launchDesktopApp({ workspace });
    const reopened = desktop.page;
    await expect(reopened.getByText("The shop is ready for review.")).toBeVisible();
    await reopened.getByLabel("Message Review the launch").fill("Unsent draft");
    await reopened.getByRole("button", { name: "New canvas" }).click();
    await expect(reopened.locator("[data-current-canvas] .cv-welcome")).toBeVisible();
    await expect(reopened.getByText("The shop is ready for review.")).toHaveCount(0);
    await reopened.getByRole("button", { name: "Link thread", exact: true }).click();
    await reopened.getByTestId("t3-code-thread").filter({ hasText: thread.title }).click();
    await reopened
      .getByRole("dialog")
      .getByRole("button", { name: "Link thread", exact: true })
      .click();
    await expect(reopened.getByLabel("Message Review the launch")).toHaveValue("");
    await reopened
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: "Canvas", exact: true })
      .click();
    await expect(reopened.getByLabel("Message Review the launch")).toHaveValue("Unsent draft");
    expect(t3.calls.filter((c) => c.tool === "t3_thread_send")).toHaveLength(1);
  } finally {
    await t3.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("a signed-out connected home still opens Room without private thread controls", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | undefined;
  try {
    const workspaceId = randomUUID();
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: "http://127.0.0.1:3773", ownerUserId: "owner" },
      },
    ]);
    const folder = join(workspace.homeDir, ".t3", "userdata");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "server-runtime.json"),
      JSON.stringify({ origin: "http://127.0.0.1:3774" }),
    );
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await page.getByRole("button", { name: "New canvas", exact: true }).first().click();
    const welcome = page.locator("[data-current-canvas] .cv-welcome");
    await expect(welcome).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry loading private threads" })).toHaveCount(
      0,
    );
    await expect(welcome.getByRole("button", { name: "New thread" })).toHaveCount(0);
    await welcome.getByRole("button", { name: "Library" }).click();
    await expect(page.locator(".cv-add-entry").filter({ hasText: "Room" }).first()).toBeVisible();
    await expect(page.locator(".cv-add-entry").filter({ hasText: "Link thread" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await welcome.getByRole("button", { name: "Room" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

// Where a widget sits on the canvas, whatever the pan and zoom.
const placed = (widget: Locator) =>
  widget.evaluate((element: HTMLElement) => {
    const at = new DOMMatrix(element.style.transform);
    return {
      x: at.e,
      y: at.f,
      width: parseFloat(element.style.width),
      height: parseFloat(element.style.height),
    };
  });

test("a widget dragged to another canvas lands clear of the thread there", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | undefined;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "# Garden plan\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    const canvas = page.locator("[data-current-canvas]");
    const tab = (name: string) =>
      page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name, exact: true });
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    // The other canvas holds one thread, in the middle, where the note would land.
    const bounds = await placed(garden);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    await expect(canvas.locator(".cv-welcome")).toBeVisible();
    const canvasId = await canvas.getAttribute("data-current-canvas");
    const thread = { id: randomUUID(), threadId: "launch", title: "Review the launch", bounds };
    await writeFile(
      join(workspace.homeDir, "canvas-threads.json"),
      JSON.stringify([{ ...thread, workspaceId, canvasId }]),
    );
    await tab("Canvas").click();
    const note = canvas.locator(".cv-card", { hasText: "Garden plan" });
    await expect(note).toBeVisible();
    await cameraStill(page);
    await note.locator(".cv-grip").dragTo(tab("Canvas 2"));
    await expect(page.getByText("Added to Canvas 2.")).toBeVisible();
    await tab("Canvas 2").click();
    const link = canvas.locator(".cv-card", { hasText: thread.title });
    await expect(link).toBeVisible();
    await expect(note).toBeVisible();
    const [a, b] = [await placed(note), await placed(link)];
    expect(b).toEqual(bounds);
    expect(
      a.x >= b.x + b.width ||
        b.x >= a.x + a.width ||
        a.y >= b.y + b.height ||
        b.y >= a.y + a.height,
    ).toBe(true);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

type Widget = { widget: Locator; bounds: Awaited<ReturnType<typeof placed>> };

test("Undo after Tidy leaves alone a thread moved or removed since", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | undefined;
  try {
    await writeWorkspaceFiles(workspace, [{ path: "Garden.md", contents: "# Garden plan\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    const canvas = page.locator("[data-current-canvas]");
    const tab = (name: string) =>
      page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name, exact: true });
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const garden = await placeCanvasFile(page, "Garden.md");
    const start = await placed(garden);
    const canvasId = await canvas.getAttribute("data-current-canvas");
    const links = ["Review the launch", "Check shipping", "Order the seeds"].map((title, i) => ({
      id: randomUUID(),
      threadId: "thread-" + i,
      title,
      workspaceId,
      canvasId,
      bounds: { ...start, x: start.x + 90 * (i + 1), y: start.y + (start.height + 60) * (i + 1) },
    }));
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    await expect(canvas.locator(".cv-welcome")).toBeVisible();
    await writeFile(join(workspace.homeDir, "canvas-threads.json"), JSON.stringify(links));
    await tab("Canvas").click();
    const [kept, moved, removed] = ([0, 1, 2] as const).map((i) => ({
      bounds: links[i]!.bounds,
      widget: canvas.locator(".cv-card", { hasText: links[i]!.title }),
    })) as [Widget, Widget, Widget];
    await expect(removed.widget).toBeVisible();

    await tab("Canvas").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Tidy widgets" }).click();
    for (const { widget, bounds } of [kept, moved, removed])
      await expect.poll(() => placed(widget)).not.toEqual(bounds);
    await cameraStill(page);
    const tidied = await placed(moved.widget);
    for (let i = 0; i < 25; i++) await moved.widget.locator(".cv-grip").press("ArrowDown");
    const chosen = { ...tidied, y: tidied.y + 200 };
    await expect.poll(() => placed(moved.widget)).toEqual(chosen);
    await widgetMenu(removed.widget, "Remove from canvas");
    await expect(removed.widget).toHaveCount(0);

    // Undo still shows what it did after a look at another canvas.
    await tab("Canvas 2").click();
    await expect(canvas.locator(".cv-welcome")).toBeVisible();
    await tab("Canvas").click();
    await expect(kept.widget).toBeVisible();

    // Removing the thread took the notice's place, and the bell still offers Undo.
    await page.getByTestId("notice-center-toggle").click();
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    await notices
      .locator("[data-notice-row]", { hasText: "Tidied the widgets." })
      .getByRole("button", { name: "Undo" })
      .click();
    if (await notices.isVisible()) await page.keyboard.press("Escape");
    await expect.poll(() => placed(garden)).toEqual(start);
    await expect.poll(() => placed(kept.widget)).toEqual(kept.bounds);
    expect(await placed(moved.widget)).toEqual(chosen);
    await expect(page.getByText("Could not move all the thread widgets.")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
