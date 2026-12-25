import { expect, test } from "@playwright/test";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startFakeT3Code } from "../src/testing/fakeT3Code";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp } from "./helpers/desktopApp";
import { cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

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

test("a question on a settled canvas posts one Notice that opens its widget", async () => {
  test.skip(process.platform !== "win32", "Uses the Windows test profile’s encrypted storage.");
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const t3 = await startFakeT3Code();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | undefined;
  try {
    const folder = join(workspace.homeDir, ".t3", "userdata");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "server-runtime.json"), JSON.stringify({ origin: t3.origin }));
    let asks = false;
    const thread = () => ({
      threadId: "design",
      title: "Review the launch",
      projectId: "shop",
      model: "Codex",
      activeRunId: asks ? "run" : null,
      latestRunId: "run",
      archived: false,
      settled: false,
      pendingRequestCount: asks ? 1 : 0,
      waitingForInput: asks,
      status: asks ? "running" : "completed",
      updatedAt: asks ? "2026-12-21T12:01:00Z" : "2026-12-21T12:00:00Z",
    });
    t3.tools.t3_project_list = () => ({
      projects: [{ id: "shop", title: "Shop" }],
      nextCursor: null,
    });
    t3.tools.t3_thread_list = ({ statuses }) => ({
      threads: [thread()].filter(
        ({ status }) => !statuses || (statuses as string[]).includes(status),
      ),
      nextCursor: null,
    });
    t3.tools.t3_pending_request = ({ action }) => {
      if (action === "list") return { requestIds: asks ? ["shipping"] : [] };
      if (action === "read")
        return {
          requestId: "shipping",
          questions: [{ id: "where", header: "Shipping", question: "Which country?", options: [] }],
        };
      asks = false;
      return { status: "answered" };
    };
    t3.tools.t3_thread_read = ({ view }) => ({
      thread: thread(),
      recentRuns: [],
      items:
        view === "messages"
          ? [
              {
                itemId: "1",
                position: 1,
                createdBy: "agent",
                text: "The shop is ready for review.",
                textTruncated: false,
              },
            ]
          : [],
    });
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await page.getByRole("button", { name: "Open an existing folder" }).click();
    await page.getByRole("button", { name: "New canvas" }).click();
    const current = page.locator("[data-current-canvas]");
    await expect(current.locator(".cv-welcome")).toBeVisible();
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
    const asked = (await current.getAttribute("data-current-canvas"))!;
    await current.getByRole("button", { name: "Link thread", exact: true }).click();
    await page.getByTestId("t3-code-thread").filter({ hasText: "Review the launch" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Link thread", exact: true })
      .click();
    const message = page.getByLabel("Message Review the launch");
    await expect(message).toBeVisible();
    // Move the view off the widget. The canvas keeps that view when the person comes back.
    await current.locator(".cv-stage").dispatchEvent("wheel", { deltaX: -3000 });
    await expect(message).not.toBeInViewport();
    await page.getByRole("button", { name: "New canvas" }).click();
    await expect(current).not.toHaveAttribute("data-current-canvas", asked);
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: "Canvas", exact: true })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settle canvas" }).click();
    await expect(message).toHaveCount(0);

    const shoot = async (name: string) => {
      const dir = process.env.UI_AUDIT_SHOT_DIR;
      if (!dir) return;
      await mkdir(dir, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
      }
    };
    asks = true;
    const said = 'A T3 Code thread on "Canvas" is waiting for your answer';
    const toast = page.getByTestId("sent-notice-toast").filter({ hasText: said });
    await expect(toast).toBeVisible({ timeout: 30_000 });
    // A pointer over a toast keeps it from fading while both themes are shot.
    await toast.hover();
    await shoot("waiting-toast");
    await page.getByTestId("notice-center-toggle").click();
    const row = page
      .getByRole("dialog", { name: "Notices", exact: true })
      .locator("[data-notice-row]")
      .filter({ hasText: said });
    await expect(row).toHaveCount(1);
    await expect(row).not.toContainText("Which country?");
    await shoot("waiting-notices");
    await row.getByText(said).click();
    await expect(current).toHaveAttribute("data-current-canvas", asked);
    // The question takes the message box's place until it is answered.
    const answer = page.getByRole("button", { name: "Answer question" });
    await expect(answer).toBeInViewport();
    await shoot("waiting-opened");

    await answer.click();
    const dialog = page.getByTestId("agent-thread-answer-dialog");
    await dialog.getByRole("textbox").fill("Singapore");
    await dialog.getByTestId("agent-thread-answer-submit").click();
    await expect(dialog).toHaveCount(0);
    await page.getByTestId("notice-center-toggle").click();
    await expect(page.getByRole("dialog", { name: "Notices", exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    await t3.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
