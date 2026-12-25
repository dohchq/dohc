import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { startFakeT3Code } from "../src/testing/fakeT3Code";
import { openAgentRoom } from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
} from "./helpers/workspace";

test("questions from a Room and a T3 Code thread are answered one after another from another canvas", async () => {
  test.skip(process.platform !== "win32", "Uses the Windows test profile’s encrypted storage.");
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  const t3 = await startFakeT3Code();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const runner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
    await writeFile(
      join(workspace.homeDir, USER_SETTINGS_FILE),
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        agents: {
          default: {
            name: "Nova",
            hue: "olive",
            launch: { command: `node "${runner}" ask` },
            changesFiles: true,
            enabled: true,
            timeoutMinutes: 5,
          },
        },
      }),
    );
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
      status: asks ? "waiting" : "completed",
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
    t3.tools.t3_thread_read = () => ({ thread: thread(), recentRuns: [], items: [] });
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

    desktop = await launchDesktopApp({ workspace });
    let page = desktop.page;
    await openWorkspaceFromFirstRun(page, workspace);
    const token = await desktop.app.evaluate(({ safeStorage }) =>
      safeStorage.encryptString("token-1").toString("base64"),
    );
    await writeFile(
      join(workspace.homeDir, "dohc-t3-code.json"),
      JSON.stringify({
        version: 2,
        origin: t3.origin,
        expiresAtMs: Date.now() + 3_600_000,
        token,
        access: null,
      }),
    );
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

    // One canvas has a Room with an agent, another a linked thread. The person works on a third.
    await openAgentRoom(page);
    const ask = page.getByTestId("chats-lane-composer");
    await ask.fill("plan the release");
    // A Room that was only just made may not take the first Enter. The words stay until one does.
    await expect(async () => {
      if (await ask.inputValue()) await ask.press("Enter");
      await expect(ask).toHaveValue("", { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    const count = page.getByTestId("needs-you-count");
    await expect(count).toHaveAccessibleName("1 question needs you", { timeout: 30_000 });
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const current = page.locator("[data-current-canvas]");
    await current.getByRole("button", { name: "Link thread", exact: true }).click();
    await page.getByTestId("t3-code-thread").filter({ hasText: "Review the launch" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Link thread", exact: true })
      .click();
    await expect(page.getByLabel("Message Review the launch")).toBeVisible();
    await createCanvas(page);
    const here = (await current.getAttribute("data-current-canvas"))!;
    const composer = current.getByTestId("chats-lane-composer");
    await composer.fill("Half a thought");
    asks = true;
    await expect(count).toHaveAccessibleName("2 questions need you", { timeout: 30_000 });
    // Nothing opened and nothing took the keyboard.
    await expect(composer).toBeFocused();
    await expect(page.getByTestId("needs-you")).toHaveCount(0);
    await shoot("needs-you-count");

    await count.click();
    let list = page.getByTestId("needs-you");
    await expect(list.getByTestId("needs-you-question")).toHaveText("Which day do we ship?");
    await shoot("needs-you-room");
    // By keyboard: a number, then Enter, sends that choice. The next question takes the typing.
    await expect(list.getByRole("button", { name: "Friday" })).toBeFocused();
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    await expect(list.getByText("Which country?")).toBeVisible();
    await expect(list.getByRole("textbox")).toBeFocused();
    await page.keyboard.type("Singapore, then");
    await shoot("needs-you-thread");
    await expect(current).toHaveAttribute("data-current-canvas", here);

    // The Room's agent took the first answer and went on. Looking there keeps the list and what was typed.
    const tabs = page.getByRole("navigation", { name: "Open canvases" }).getByRole("button");
    await tabs.first().click();
    await expect(current.getByText("going with Friday")).toBeVisible();
    await expect(list.getByRole("textbox")).toHaveValue("Singapore, then");
    await tabs.last().click();
    await expect(current).toHaveAttribute("data-current-canvas", here);

    // The answer begun is still there after a restart.
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    page = desktop.page;
    await page.getByTestId("needs-you-count").click({ timeout: 30_000 });
    list = page.getByTestId("needs-you");
    await expect(list.getByRole("textbox")).toHaveValue("Singapore, then");
    await list.getByRole("textbox").fill("Singapore");
    await list.getByRole("button", { name: "Answer", exact: true }).click();
    await expect(list.getByText("All clear")).toBeVisible();
    await expect(list.getByTestId("needs-you-sent")).toHaveText(/^Sent to .+: Singapore$/u);
    await shoot("needs-you-clear");
    expect(t3.calls.find((call) => call.args.action === "respond")?.args).toMatchObject({
      threadId: "design",
      requestId: "shipping",
      answers: { where: "Singapore" },
    });
    // The count leaves without moving a tab from under the pointer.
    const row = page.getByRole("navigation", { name: "Open canvases" });
    const tabsAt = await row.boundingBox();
    await list.getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("needs-you-count")).toHaveCount(0);
    expect(await row.boundingBox()).toEqual(tabsAt);
    await expect(page.locator("[data-current-canvas]")).toHaveAttribute(
      "data-current-canvas",
      here,
    );
  } finally {
    await t3.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
