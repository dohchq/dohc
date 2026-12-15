import { holdSystemClipboard } from "./helpers/systemClipboard";
import { desktopPins, settingsNavPin } from "../src/testPins";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { canonicalWorkspaceRoot } from "../src/workspaces/createWorkspaceFolder";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { installFakeAgentTools, openMyAgent } from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { createRecord, editCell, fieldCells } from "./helpers/dataCollection";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
  seedWorkspaceManifest,
  type TempWorkspace,
  openSettings,
  openChatsView,
} from "./helpers/workspace";

const REPORT = "done: checked the exports";
const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");

test("Add an agent in Chats opens the Settings sheet, each installed tool replies to Check, and a group mention dispatches", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-profile-e2e");
    // A conversation the person started in Claude Code's own window in this
    // workspace's folder, for Ada to continue.
    const claudeHome = join(temp.baseDir, "claude home");
    const picked = "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e01";
    const rootPath = canonicalWorkspaceRoot(temp.rootPath);
    const projects = join(claudeHome, "projects", rootPath.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(projects, { recursive: true });
    await writeFile(
      join(projects, `${picked}.jsonl`),
      [
        {
          type: "user",
          message: { role: "user", content: "Plan the hello app" },
          cwd: rootPath,
          entrypoint: "cli",
        },
        { type: "custom-title", customTitle: "Hello app plan", sessionId: picked },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const sessions = join(temp.baseDir, "runner sessions.jsonl");
    const env = {
      ...(await installFakeAgentTools(temp)),
      CLAUDE_CONFIG_DIR: claudeHome,
      FAKE_RUNNER_SESSIONS: sessions,
    };
    desktop = await launchDesktopApp({ workspace: temp, env });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    // No runner is set up yet, so there is no agent channel: adding the
    // agent is the opt-in that creates it.
    await openChatsView(page);
    // Chats offers Add an agent until there is one, then Manage agents. Both
    // open Settings › Agents, and Add an agent opens its Add agent sheet.
    const settings = page.getByTestId(desktopPins.settingsDialog);
    const sheet = page.getByTestId("agent-add-sheet");
    for (const [tool, name] of [
      ["claude", "Ada"],
      ["codex", "Nova"],
    ] as const) {
      const chats = await openChatsView(page);
      if (tool === "claude") await chats.getByTestId("chats-add-agent-open").click();
      else {
        await chats.getByTestId("chats-manage-agent").click();
        await settings.getByTestId("agent-add").click();
      }
      await expect(sheet).toBeVisible();
      await sheet.getByTestId(`agent-runs-with-${tool}`).click();
      await sheet.getByTestId("agent-add-name").fill(name);
      await sheet.getByRole("button", { name: "Next" }).click();
      // Ada continues the conversation from Claude Code. Nova starts a new one.
      if (tool === "claude")
        await sheet.getByTestId("tool-thread").filter({ hasText: "Hello app plan" }).click();
      else await expect(sheet.getByTestId("tool-threads-empty")).toBeVisible();
      await sheet.getByTestId("agent-add-confirm").click();
      await expect(sheet).toHaveCount(0);
      // Adding an agent dohc starts checks it at once. A second check started
      // before this one's runner exits would find the workspace busy.
      await settings.locator(`[data-testid="agent-row"][aria-label="${name}"]`).click();
      await expect(settings.getByTestId("agent-page-thread-title")).toContainText(
        tool === "claude" ? "Hello app plan" : "Starts with the next message",
      );
      await expect(settings.getByTestId("agent-check-state")).toContainText(/Replied in \d+ s/u);
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);
    }
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "general" })
      .click();
    await page.getByTestId("chats-new-thread-composer").fill("@Nova check the exports");
    await page.getByTestId("chats-new-thread-composer").press("Enter");
    await expect(page.getByTestId("chats-message").filter({ hasText: REPORT })).toHaveCount(1);

    // The Codex run's log starts with the thread's id, not with its prompt,
    // which holds the whole chat.
    await page
      .getByTestId("chats-message")
      .filter({ hasText: REPORT })
      .getByTestId("chats-run-chip")
      .click();
    const log = await readFile(
      (await page.getByTestId("chats-run-log-path").textContent())!,
      "utf8",
    );
    expect(log).toContain('"type":"thread.started"');
    expect(log).not.toContain("check the exports");

    await page.keyboard.press("Escape");
    await page.getByTestId("chats-thread-back").click();
    await page.getByTestId("chats-new-thread-composer").fill("@Ada Make the hello app");
    await page.getByTestId("chats-new-thread-composer").press("Enter");
    await expect(page.getByTestId("chats-message").filter({ hasText: REPORT })).toHaveCount(1);
    expect(await readFile(join(temp.rootPath, "apps/hello/src/App.tsx"), "utf8")).toContain(
      "<h1>Hello</h1>",
    );
    // Nova's chat started its thread, and Ada's continued the picked one.
    expect(
      (await readFile(sessions, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      { tool: "codex", flag: "new" },
      { tool: "claude", flag: "--resume", sessionId: picked },
    ]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

type RunnerMode =
  | "report"
  | "silent-fail"
  | "ask"
  | "multi-ask"
  | "write-report"
  | "react"
  | "hold";

function runnerCommand(mode: RunnerMode, ...args: string[]): string {
  const quoted = (value: string) => `"${value.replaceAll('"', '\\"')}"`;
  return [`node ${quoted(fakeRunner)} ${mode}`, ...args.map(quoted)].join(" ");
}

async function seedRunnerSettings(
  temp: Pick<TempWorkspace, "homeDir">,
  mode: RunnerMode,
  ...args: string[]
): Promise<string> {
  const command = runnerCommand(mode, ...args);
  const settings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    profile: { preferredName: "Sam" },
    agents: {
      default: {
        name: "Nova",
        hue: "olive",
        launch: { command },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 1,
      },
    },
  };
  await writeFile(join(temp.homeDir, USER_SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`);
  return command;
}

test("picking the agent in a group's post says it runs when you send, and the offer leaves after the send", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-offer-e2e");
    const command = await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "general" })
      .click();

    const composer = page.getByTestId("chats-new-thread-composer");
    await composer.pressSequentially("@Nova");
    await page
      .locator('[data-testid="chats-new-thread-mention-option"][data-candidate-id="agent:default"]')
      .click();
    const offer = page.getByTestId("composer-agent-offer");
    await expect(offer).toHaveAttribute("data-state", "runs");
    await expect(offer.getByTestId("composer-agent-offer-words")).toHaveText("Runs when you send");

    await composer.pressSequentially("check the exports");
    await composer.press("Enter");
    await expect(page.getByTestId("chats-message").filter({ hasText: REPORT })).toHaveCount(1);
    await expect(page.getByTestId("composer-agent-offer")).toHaveCount(0);

    const runChip = page
      .getByTestId("chats-message")
      .filter({ hasText: REPORT })
      .getByTestId("chats-run-chip");
    await expect(runChip).toHaveText("Details");
    await runChip.click();
    await expect(page.getByTestId("chats-run-popover")).toBeVisible();
    await expect(page.getByTestId("chats-run-command")).toHaveText(command);
    await expect(page.getByTestId("chats-run-id")).not.toBeEmpty();
    await expect(page.getByTestId("chats-run-exit-code")).toHaveText("0");
    expect(
      await page
        .getByTestId("chats-run-popover")
        .evaluate((popover) => popover.scrollWidth <= popover.clientWidth),
    ).toBe(true);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("the agent dispatches a fresh successful run for each human message", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-report-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    const composer = page.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");

    const agentReplies = page.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(agentReplies).toHaveCount(1);
    await expect(agentReplies.first().getByTestId("chats-lane-agent-badge")).toHaveText("Agent");

    // A second committed human message is a second ledger trigger. The same
    // report arriving again, in the same conversation, proves the first
    // trigger was durably acked rather than accidentally replayed.
    await composer.fill("also audit the export totals");
    await composer.press("Enter");
    await expect(agentReplies).toHaveCount(2);
    await expect(page.getByTestId("chats-lane-message")).toHaveCount(4);
    await expect(agentReplies.nth(1).getByTestId("chats-lane-agent-badge")).toHaveText("Agent");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Stop in the agent's chat ends its live run and returns to the composer", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-stop-e2e");
    // The runner holds until dohc ends its run, so Stop stays until pressed.
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    const composer = page.getByTestId("chats-lane-composer");
    await composer.fill("keep working");
    await composer.press("Enter");
    const stop = page.getByTestId("chats-lane-stop-agent-run");
    await expect(stop).toBeVisible();

    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(composer).toBeFocused();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Ask about a record keeps the draft and waits for Send", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const command = await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    const file = join(temp.homeDir, USER_SETTINGS_FILE);
    const settings: DesktopUserSettings = JSON.parse(await readFile(file, "utf8"));
    settings.agents.second = {
      name: "Atlas",
      hue: "olive",
      launch: { command },
      changesFiles: true,
      enabled: true,
      timeoutMinutes: 1,
    };
    await writeFile(file, JSON.stringify(settings));
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await page.keyboard.press("ControlOrMeta+k");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "New Collection", exact: true })
      .click();
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Volunteers");
    await create.getByTestId("new-collection-create").click();
    const list = page.getByRole("region", { name: "Volunteers", exact: true });
    await list.getByRole("grid").getByRole("button", { name: "Add field" }).click();
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByRole("textbox", { name: "Name", exact: true }).fill("Role");
    await fields.getByRole("button", { name: "Review change", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Review Collection change" });
    await review.getByLabel("I reviewed this change and its effect on existing data").check();
    await review.getByRole("button", { name: "Approve change", exact: true }).click();
    await expect(review).toBeHidden();
    await createRecord(list, "Mia");
    await editCell(list, await fieldCells(list, "Role"), "Registration desk");
    await createRecord(list, "Theo");
    await expect(await fieldCells(list, "Name")).toHaveText(["Mia", "Theo"]);
    const bar = page.getByRole("group", { name: "Canvas", exact: true });
    await bar.getByRole("button", { name: "Add chat" }).click();
    await page.getByRole("menuitem", { name: /Nova/ }).click();
    const box = page.getByTestId("chats-lane-composer");
    await box.fill("Where do I need help?");
    const ask = page.getByRole("button", { name: "Ask about Mia" });
    await ask.click();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("Where do I need help?");
    const picker = page.getByRole("button", { name: /Switch agent/ });
    await expect(picker).toContainText("Nova");
    await picker.click();
    await page.getByRole("menuitemradio", { name: "Atlas" }).click();
    await expect(picker).toContainText("Atlas");
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("");
    await expect(page.getByTestId("chats-lane-added-link")).toHaveCount(0);
    await expect(ask).toBeVisible();
    await box.fill("For Atlas only");
    await picker.click();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await picker.press("Enter");
    await page.getByRole("menuitemradio", { name: "Nova" }).press("Enter");
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("Where do I need help?");
    await page.getByText("Live record in this question", { exact: true }).click();
    await expect(page.getByText("Mia · Registration desk", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Ask about Theo" }).click();
    const chips = page.getByTestId("chats-lane-added-link");
    await expect(chips).toHaveText(["1 · Mia", "2 · Theo"]);
    await expect(page.getByText("2 live records in this question")).toBeVisible();
    const marks = page.getByText("In your question", { exact: true });
    await expect(marks).toHaveCount(2);
    await chips.filter({ hasText: "Theo" }).getByRole("button", { name: "Remove link" }).click();
    await expect(chips).toHaveText([/Mia/]);
    await expect(marks).toHaveCount(1);
    await page.getByText("Live record in this question", { exact: true }).click();
    await expect(page.getByText("Mia · Registration desk", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Remove link" }).click();
    await expect(page.getByText("In your question", { exact: true })).toBeHidden();
    await ask.click();
    await expect(page.getByText("In your question", { exact: true })).toBeVisible();
    await expect(page.getByTestId("chats-lane-message")).toHaveCount(0);
    await box.press("Enter");
    const stop = bar.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible();
    await bar.getByRole("button", { name: "Add chat" }).click();
    await page.getByRole("menuitem", { name: /Atlas/ }).click();
    await expect(box).toHaveCount(1);
    await expect(box).toHaveValue("For Atlas only");
    await expect(page.getByRole("button", { name: "Expand widget" })).toHaveCount(2);
    await stop.click();
    await expect(stop).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a chat widget notices a linked record edit and Stop stays reachable in an expanded Collection", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await page.keyboard.press("ControlOrMeta+k");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "New Collection", exact: true })
      .click();
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Feedback");
    await create.getByTestId("new-collection-create").click();
    const list = page.getByRole("region", { name: "Feedback", exact: true });
    await createRecord(list, "Lost my place");
    await list.getByRole("button", { name: "Open Lost my place", exact: true }).click();
    const bar = page.getByRole("group", { name: "Canvas", exact: true });
    await bar.getByRole("button", { name: "Add chat" }).click();
    await page.getByRole("menuitem", { name: /Nova/ }).click();
    const box = page.getByTestId("chats-lane-composer");
    await box.fill("Turn this into a test.");
    await page.getByRole("button", { name: "Reference Record in Feedback" }).click();
    await expect(page.getByRole("list", { name: "Added links and files" })).toContainText(
      "Record in Feedback",
    );
    await expect(page.getByText("Live record in this question", { exact: true })).toBeVisible();
    const stop = bar.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toHaveCount(0);
    await box.press("Enter");
    await expect(stop).toBeVisible();
    await box.fill("Another detail");
    await page.getByRole("button", { name: "Close record" }).click();
    await editCell(list, await fieldCells(list, "Name"), "Lost the price field");
    await list.getByRole("button", { name: "Open Lost the price field", exact: true }).click();
    await expect(page.getByText(/This record changed since you asked/)).toBeVisible();
    await page.getByTestId("editor-tabs-new-tab").last().click();
    await page.getByRole("tab", { name: /Nova/ }).click();
    await expect(page.getByText(/This record changed since you asked/)).toBeVisible();
    await page.getByRole("button", { name: "Expand widget" }).first().click();
    await expect(box).toBeHidden();
    await stop.click();
    await expect(stop).toHaveCount(0);
    await bar.getByRole("button", { name: "Back to canvas" }).click();
    await expect(box).toHaveValue("Another detail");
    await bar.getByRole("button", { name: "Canvas", exact: true }).click();
    await bar.getByRole("button", { name: "Add widget" }).click();
    await expect(page.getByTestId("start-surface")).toBeInViewport({ ratio: 0.9 });
    await expect(box).toHaveValue("Another detail");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Resume and Stop in an open post start and end its agent's run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-post-stop-e2e");
    // The runner holds until dohc ends its run, so Stop stays until pressed.
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    // Agent replies wait while paused, so the post opens with its run queued.
    await setDispatchPaused(page, true);
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "general" })
      .click();
    await page.getByTestId("chats-new-thread-composer").fill("@Nova keep working");
    await page.getByTestId("chats-new-thread-composer").press("Enter");
    const post = page.getByTestId("chats-thread-view");
    const resume = post.getByTestId("chats-resume-computer-dispatch");
    await expect(resume).toBeVisible();

    await resume.click();
    const stop = post.getByTestId("chats-stop-agent-run");
    await expect(stop).toBeVisible();
    await expect(resume).toHaveCount(0);

    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(post.getByTestId("chats-run-strip")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a person's reaction and their agent's same reaction stand side by side", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-reaction-e2e");
    await seedRunnerSettings(temp, "react");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    const composer = page.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");
    await expect(page.getByTestId("chats-lane-message").filter({ hasText: REPORT })).toHaveCount(1);

    const thumbs = page
      .getByTestId("chats-lane-message")
      .filter({ hasText: "audit the projections" })
      .locator('[data-testid$="-reaction-pill"][data-emoji="👍"]');
    await expect(thumbs).toHaveAttribute("aria-label", "👍 1, Nova");
    await expect(thumbs).toHaveAttribute("aria-pressed", "false");

    await thumbs.click();
    await expect(thumbs).toHaveAttribute("aria-pressed", "true");
    await expect(thumbs).toHaveAttribute("aria-label", /^👍 2, /u);

    await thumbs.click();
    await expect(thumbs).toHaveAttribute("aria-label", "👍 1, Nova");
    await expect(thumbs).toHaveAttribute("aria-pressed", "false");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent's reply in Notices opens its conversation at the reply, washed and focused", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-notice-open-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    // The first reply lands while its chat is on screen. Its run's notice
    // comes later, once the run has ended. This reads the list on each change,
    // as Notices does, so it sees the notice arrive before Notices dismisses it.
    const runNotices = await page.evaluateHandle(() => {
      const api = (
        window as unknown as {
          dohcDesktop: {
            listNotices(
              payload: Record<string, never>,
            ): Promise<{ notices: Array<{ kind: string }> }>;
            onNoticesChanged(listener: () => void): () => void;
          };
        }
      ).dohcDesktop;
      const listed = async () =>
        (await api.listNotices({})).notices.filter((notice) => notice.kind === "agent-run").length;
      const state = { arrived: false, listed, stop: () => {} };
      state.stop = api.onNoticesChanged(() => {
        void listed().then((count) => {
          if (count > 0) state.arrived = true;
        });
      });
      return state;
    });
    const composer = page.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");
    const agentReplies = page.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(agentReplies).toHaveCount(1);
    await expect
      .poll(
        () => runNotices.evaluate(async (state) => state.arrived && (await state.listed()) === 0),
        { timeout: 30_000 },
      )
      .toBe(true);
    await runNotices.evaluate((state) => state.stop());

    // Ask again with the chat closed, so the reply arrives as a notice. The
    // conversation is an editor tab: another sidebar view leaves it on screen.
    await page.getByRole("button", { name: "Close Nova", exact: true }).click();
    await expect(page.getByTestId("chats-lane-message")).toHaveCount(0);
    await page.evaluate(async (workspaceId) => {
      const api = (
        window as unknown as {
          dohcDesktop: {
            listChatChannels(payload: {
              workspaceId: string;
            }): Promise<{ channels: Array<{ id: string; kind: string }> }>;
            listChannelThreads(payload: {
              workspaceId: string;
              channelId: string;
              lane: "chat";
            }): Promise<{ threads: Array<{ id: string }> }>;
            sendChatMessage(payload: {
              workspaceId: string;
              threadId: string;
              body: string;
            }): Promise<unknown>;
          };
        }
      ).dohcDesktop;
      const { channels } = await api.listChatChannels({ workspaceId });
      const agent = channels.find((channel) => channel.kind === "agent");
      if (!agent) throw new Error(`no agent channel in ${workspaceId}`);
      const {
        threads: [conversation],
      } = await api.listChannelThreads({ workspaceId, channelId: agent.id, lane: "chat" });
      if (!conversation) throw new Error("the agent channel has no conversation");
      await api.sendChatMessage({
        workspaceId,
        threadId: conversation.id,
        body: "also audit the export totals",
      });
    }, workspaceId);

    const shots = async (name: string) => {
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

    const toast = page.getByTestId("sent-notice-toast").filter({ hasText: "Nova" });
    const toastOpen = toast.getByTestId("sent-notice-toast-open");
    await expect(toastOpen).toBeVisible();
    await expect(toast.getByTestId("sent-notice-toast-body")).toHaveText(REPORT);
    await toastOpen.hover();
    await shots("notice-toast-open-hover");
    // The toast fades on its own; still here means the frames caught it.
    await expect(toastOpen).toBeVisible();

    await page.getByTestId("notice-center-toggle").click();
    const center = page.getByTestId("notice-center");
    const row = center
      .locator('li[data-testid^="sent-notice-"]')
      .filter({ hasText: "Nova" })
      .first();
    await expect(row).toBeVisible();
    await row.hover();
    await shots("notice-row-hover");
    expect(
      await row.evaluate(
        (node) =>
          getComputedStyle(node).cursor === "pointer" ||
          getComputedStyle(node.querySelector("[data-notice-open]")!, "::after").cursor ===
            "pointer",
      ),
    ).toBe(true);
    await expect(row).toContainText(REPORT);
    await expect(row.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
    await expect(row.getByTestId(/-dismiss$/u)).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(row.locator("time")).toBeVisible();
    await shots("notice-row-rest");
    await page.mouse.move(0, 0);
    await page.keyboard.press("ArrowDown");
    await expect(row.locator("[data-notice-open]")).toBeFocused();
    await shots("notice-row-focus");

    await row.click();
    await expect(center).toHaveCount(0);
    await expect(page.getByTestId("chats-channel-title")).toHaveText("Nova");
    const landed = page.locator('[data-testid="chats-lane-message"].dohc-target-flash');
    await expect(landed).toHaveCount(1);
    await expect(landed).toContainText(REPORT);
    await expect(landed).toBeFocused();
    await expect(landed).toHaveAttribute(
      "data-message-id",
      (await agentReplies.nth(1).getAttribute("data-message-id")) ?? "",
    );
    if (process.env.UI_AUDIT_SHOT_DIR) {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `notice-landed-reply-${theme}.png`),
        });
      }
    }
    await expect(landed).toHaveCount(0);

    await page.getByTestId("notice-center-toggle").click();
    await expect(
      center.locator('li[data-testid^="sent-notice-"]').filter({ hasText: "Nova" }),
    ).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a dispatched run's credential stays out of its log, History, and chat", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-credential-e2e";
  // The fake runner leaves its run's secret here, outside the workspace and dohc's folders.
  const runFile = join(temp.baseDir, "run.json");

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "write-report");
    desktop = await launchDesktopApp({ workspace: temp, env: { FAKE_RUNNER_RUN_FILE: runFile } });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    const composer = page.getByTestId("chats-lane-composer");
    await composer.fill("write the run notes");
    await composer.press("Enter");
    await expect(page.getByTestId("chats-lane-message").filter({ hasText: REPORT })).toHaveCount(1);
    // Read once the run has ended, so its log is complete.
    await expect
      .poll(
        () =>
          page.evaluate(async (id) => {
            const api = (
              window as unknown as {
                dohcDesktop: {
                  getAgentRunStatus(payload: {
                    workspaceId: string;
                  }): Promise<{ activeRun: unknown }>;
                };
              }
            ).dohcDesktop;
            return (await api.getAgentRunStatus({ workspaceId: id })).activeRun;
          }, workspaceId),
        { timeout: 60_000 },
      )
      .toBeNull();

    const run = JSON.parse(await readFile(runFile, "utf8")) as { secret: string; threadId: string };
    expect(run.secret).toMatch(/^[a-f0-9]{64}$/u);
    const read = () =>
      page.evaluate(
        async ({ id, threadId }) => {
          const api = (
            window as unknown as {
              dohcDesktop: {
                listChatMessages(payload: {
                  workspaceId: string;
                  threadId: string;
                }): Promise<unknown>;
                listEngineMoments(payload: {
                  workspaceId: string;
                }): Promise<{ moments: Array<{ path: string; authors?: unknown[] }> }>;
              };
            }
          ).dohcDesktop;
          return {
            messages: await api.listChatMessages({ workspaceId: id, threadId }),
            moments: (await api.listEngineMoments({ workspaceId: id })).moments,
          };
        },
        { id: workspaceId, threadId: run.threadId },
      );
    await expect
      .poll(
        async () =>
          (await read()).moments.find((moment) => moment.path === "notes/run.txt")?.authors,
      )
      .toEqual([expect.objectContaining({ kind: "agent", agentId: "default" })]);
    const { messages, moments } = await read();
    expect(JSON.stringify(messages)).toContain(REPORT);

    const logs = join(temp.homeDir, "run-logs");
    const files = (await readdir(logs, { withFileTypes: true })).filter((entry) => entry.isFile());
    const left = await Promise.all(files.map((entry) => readFile(join(logs, entry.name), "utf8")));
    expect(left.join("\n")).toContain("notes/run.txt");
    for (const text of [
      ...left,
      JSON.stringify(moments),
      JSON.stringify(messages),
      await page.locator("body").innerText(),
    ]) {
      expect(text).not.toContain(run.secret);
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent's question with choices is a poll; picking one answers it and the answer reaches the next run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-ask-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "ask");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);
    const shoot = async (name: string) => {
      if (!process.env.UI_AUDIT_SHOT_DIR) return;
      await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `${name}-${theme}.png`),
        });
      }
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    };

    await page.getByTestId("chats-lane-composer").fill("plan the release");
    await page.getByTestId("chats-lane-composer").press("Enter");

    const question = page
      .getByTestId("chats-lane-message")
      .filter({ hasText: "Which day do we ship?" });
    await expect(question).toHaveCount(1);
    await expect(question.getByTestId("chats-lane-agent-badge")).toHaveText("Agent");
    await expect(question.getByTestId("chats-lane-decision-open")).toHaveText("Unanswered");
    const options = question.getByTestId("chats-lane-poll-option");
    await expect(options).toHaveText(["Friday", "Monday"]);
    await expect(question.getByTestId("chats-lane-decision-resolve")).toHaveCount(0);

    const sendAnswer = question.getByTestId("chats-lane-poll-send");
    await expect(sendAnswer).toBeDisabled();
    await options.nth(1).click();
    await expect(options.nth(1)).toHaveAttribute("data-chosen", "true");
    await expect(question.getByTestId("chats-lane-decision-open")).toHaveText("Unanswered");
    await expect(sendAnswer).toBeEnabled();
    await shoot("single-poll-staged");

    await question.getByTestId("chats-lane-poll-other").click();
    await question.getByTestId("chats-lane-poll-other-input").fill("Wednesday after QA");
    await shoot("single-poll-other");
    await question.getByTestId("chats-lane-poll-cancel").click();
    await expect(sendAnswer).toBeDisabled();

    await options.nth(1).click();
    await sendAnswer.click();
    await expect(question.getByTestId("chats-lane-decision-resolved")).toHaveText("Answered");
    await expect(options.nth(1)).toHaveAttribute("data-chosen", "true");

    // The answer is a human message, so it triggers a run. That run reads
    // the taken choice out of the conversation and reports it back.
    await expect(
      page.getByTestId("chats-lane-message").filter({ hasText: "going with Monday" }),
    ).toHaveCount(1);
    await shoot("single-poll-answered");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("multiple polls batch into one paginated dock with free-form answers, notes, and decline", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-multi-poll-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "multi-ask");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);
    const shoot = async (name: string) => {
      if (!process.env.UI_AUDIT_SHOT_DIR) return;
      await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `${name}-${theme}.png`),
        });
      }
    };

    await page.getByTestId("chats-lane-composer").fill("build money");
    await page.getByTestId("chats-lane-composer").press("Enter");

    const dock = page.getByTestId("chats-lane-multi-poll");
    await expect(dock).toBeVisible();
    await expect(dock.getByTestId("chats-lane-multi-poll-step")).toHaveText("1 of 3");
    await expect(dock.getByTestId("chats-lane-multi-poll-progress")).toHaveText("0 of 3 answered");
    await shoot("multi-poll-open");

    // Pick Q1 choice: stages without sending or waking the agent, and advances to Q2.
    await dock.getByRole("button", { name: "What you use + main screens" }).click();
    await expect(dock.getByTestId("chats-lane-multi-poll-step")).toHaveText("2 of 3");
    await expect(dock.getByTestId("chats-lane-multi-poll-progress")).toHaveText("1 of 3 answered");
    await expect(page.getByTestId("chats-lane-message")).toHaveCount(4);

    // Answer Q2 with a free-form custom answer.
    await dock.getByTestId("chats-lane-multi-poll-other").click();
    await dock.getByTestId("chats-lane-multi-poll-note").fill("Dark mode with compact cards");
    await expect(dock.getByTestId("chats-lane-multi-poll-progress")).toHaveText("2 of 3 answered");
    await dock.getByTestId("chats-lane-multi-poll-next").click();

    // Answer Q3 with a choice plus an optional note; prompt shows the full multi-line body.
    await expect(dock.getByTestId("chats-lane-multi-poll-step")).toHaveText("3 of 3");
    await expect(dock.getByTestId("chats-lane-multi-poll-prompt")).toContainText(
      "what feels unpleasant about the current app?",
    );
    await dock.getByRole("button", { name: "Synced Money workspace" }).click();
    await dock.getByTestId("chats-lane-multi-poll-note").fill("Slow startup and cramped filters");
    await expect(dock.getByTestId("chats-lane-multi-poll-submit")).toHaveText("Send 3 answers");
    await shoot("multi-poll-ready");

    // Submit once: resolves all 3 polls in one message and wakes the agent once.
    await dock.getByTestId("chats-lane-multi-poll-submit").click();
    await expect(dock).toHaveCount(0);
    await expect(page.getByTestId("chats-lane-decision-resolved")).toHaveCount(3);
    await expect(
      page.getByTestId("chats-lane-message").filter({ hasText: "batch received: all 3 answers" }),
    ).toHaveCount(1);
    await expect(page.getByTestId("chats-lane-working")).toHaveCount(0);
    await shoot("multi-poll-answered");

    // Trigger a second batch and decline it so polls do not stay hanging.
    await page.getByTestId("chats-lane-composer").fill("decline money");
    await page.getByTestId("chats-lane-composer").press("Enter");
    await expect(dock).toBeVisible();
    await expect(dock.getByTestId("chats-lane-multi-poll-step")).toHaveText("1 of 2");
    await dock.getByTestId("chats-lane-multi-poll-decline").click();
    await expect(dock).toHaveCount(0);
    await expect(page.getByTestId("chats-lane-decision-resolved")).toHaveCount(5);
    await expect(
      page.getByTestId("chats-lane-decision-resolved").filter({ hasText: "Declined" }),
    ).toHaveCount(2);
    await expect(
      page.getByTestId("chats-lane-message").filter({ hasText: "batch declined" }),
    ).toHaveCount(1);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent's open question shows Answer, which starts the reply that answers it", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-open-question-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "ask");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);
    const shoot = async (name: string) => {
      if (!process.env.UI_AUDIT_SHOT_DIR) return;
      await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `${name}-${theme}.png`),
        });
      }
    };

    await page.getByTestId("chats-lane-composer").fill("name the file");
    await page.getByTestId("chats-lane-composer").press("Enter");

    const question = page
      .getByTestId("chats-lane-message")
      .filter({ hasText: "What should I call the file?" });
    await expect(question.getByTestId("chats-lane-decision-open")).toBeVisible();
    await shoot("open-question");
    await expect(question.getByTestId("chats-lane-decision-open")).toHaveText("Unanswered");
    await expect(question.getByTestId("chats-lane-poll-option")).toHaveCount(0);

    await question.getByTestId("chats-lane-decision-resolve").click();
    const reply = page.getByTestId("chats-lane-thread-composer");
    await expect(reply).toBeFocused();
    await shoot("open-question-answering");

    await reply.fill("Call it notes.md");
    await reply.press("Enter");
    await expect(question.getByTestId("chats-lane-decision-resolved")).toHaveText("Answered");
    await expect(question.getByTestId("chats-lane-decision-resolve")).toHaveCount(0);

    const thread = page.getByTestId("chats-lane-thread-panel");
    await expect(thread.getByText("calling it notes.md")).toHaveCount(1);
    await shoot("open-question-answered");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a runner that exits silently says why under the message and posts a notice", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-failure-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "silent-fail");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await trustOpenWorkspace(desktop);
    const page = desktop.page;
    await openMyAgent(page);

    await page.getByTestId("chats-lane-composer").fill("audit the projections");
    await page.getByTestId("chats-lane-composer").press("Enter");

    const words = "Nova did not reply. Its run ended with an error.";
    const nextStep = "Message Nova to ask again.";
    const line = page.getByTestId("chats-lane-run-failed");
    await expect(line.getByRole("status")).toHaveText([words]);
    await expect(page.getByTestId("chats-lane-run-try-again")).toHaveCount(1);
    await expect(line.getByRole("button", { name: "Message Nova" })).toHaveCount(0);

    // The failure is a row in Notices. Its chat was on screen, so it posts no
    // toast in a focused window; focus differs between test hosts, so the
    // unit tests check that part. The conversation keeps only what people
    // and the agent wrote, so once the notice is there it still holds one
    // message.
    await page.getByTestId("notice-center-toggle").click();
    // An agent DM's conversation has no title, so the title names no thread.
    const center = page.getByTestId("notice-center");
    await expect(center.getByText("Nova did not reply", { exact: true })).toBeVisible();
    await expect(center.getByText("Its run ended with an error.", { exact: true })).toBeVisible();
    const messages = page.getByTestId("chats-lane-message");
    await expect(messages).toHaveCount(1);
    await expect(messages.getByTestId("chats-lane-message-author")).toHaveAttribute(
      "data-author-kind",
      "human",
    );
    await expect(messages).toContainText("audit the projections");

    await page.keyboard.press("Escape");
    await messages.hover();
    await page.getByTestId("chats-lane-reply-in-thread").click();
    const panel = page.getByTestId("chats-lane-thread-panel");
    const panelLine = panel.getByTestId("chats-lane-run-failed");
    await expect(panelLine.getByRole("status")).toHaveText([words]);

    await panelLine.getByTestId("chats-lane-run-try-again").click();
    await expect(panelLine.getByRole("status")).toHaveText([words, nextStep]);
    await expect(page.getByTestId("chats-lane-run-try-again")).toHaveCount(0);
    await page.getByTestId("notice-center-toggle").click();
    await expect(
      center.getByText(`Its run ended with an error. ${nextStep}`, { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    if (process.env.UI_AUDIT_SHOT_DIR) {
      await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `thread-run-failed-${theme}.png`),
        });
      }
    }

    // A run that fails while the person is in another chat posts a toast.
    // Agent replies wait while paused, so the post's run starts only once
    // the person is back in Nova's DM.
    await setDispatchPaused(page, true);
    await (
      await openChatsView(page)
    )
      .getByTestId("chats-channel")
      .filter({ hasText: "general" })
      .click();
    await page.getByTestId("chats-new-thread-composer").fill("@Nova check the exports");
    await page.getByTestId("chats-new-thread-composer").press("Enter");
    await expect(page.getByTestId("chats-thread-view")).toBeVisible();
    await (
      await openChatsView(page)
    )
      .locator('[data-testid="chats-my-agent"][data-agent-id="default"]')
      .click();
    await expect(page.getByTestId("chats-channel-title")).toHaveText("Nova");
    await setDispatchPaused(page, false);

    const toasts = page.getByTestId("notice-toasts");
    await expect(toasts).toContainText('Nova did not reply in "');
    await waitForVisibleAnimations(page);
    if (process.env.UI_AUDIT_SHOT_DIR) {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `toast-above-composer-${theme}.png`),
        });
      }
    }
    const box = page.getByTestId("chats-lane-composer").locator("xpath=ancestor::form[1]");
    const boxTop = await box.evaluate((node) => node.getBoundingClientRect().top);
    const toastsBottom = await toasts.evaluate((node) => node.getBoundingClientRect().bottom);
    expect(toastsBottom).toBeLessThanOrEqual(boxTop);

    await toasts.getByTestId("sent-notice-toast-open").click();
    const postLine = page.getByTestId("chats-run-failed");
    await expect(postLine.getByRole("status")).toHaveText([words]);
    await postLine.getByTestId("chats-run-try-again").click();
    const mention = postLine.getByRole("button", { name: "Mention @Nova" });
    await expect(mention).toBeVisible();
    await expect(postLine.getByRole("status")).toHaveText([words]);
    await expect(page.getByTestId("chats-run-try-again")).toHaveCount(0);
    if (process.env.UI_AUDIT_SHOT_DIR) {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `post-run-failed-${theme}.png`),
        });
      }
    }
    await mention.click();
    const comment = page.getByTestId("chats-composer");
    await expect(comment).toBeFocused();
    await expect(comment).toHaveValue("@Nova ");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Pauses or resumes agent replies on this computer, as Settings does.
async function setDispatchPaused(page: Page, paused: boolean): Promise<void> {
  await page.evaluate(
    (value) =>
      (
        window as unknown as {
          dohcDesktop: { setChatDispatchPaused(payload: { paused: boolean }): Promise<void> };
        }
      ).dohcDesktop.setChatDispatchPaused({ paused: value }),
    paused,
  );
}

function hitAtCenter(toast: Locator): Promise<string> {
  return toast.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const hit = document.elementFromPoint(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    if (hit === null) return "none";
    if (element.contains(hit)) return "toast";
    if (hit.closest("[data-dohc-modal]")) return "modal";
    return `other:${hit.tagName.toLowerCase()}`;
  });
}

test("Check in Settings gets the agent's reply without posting in its chat", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-check-no-post-e2e");
    await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await openSettings(page);
    await page.getByTestId(settingsNavPin("agents")).click();
    await page.getByTestId("agent-row").click();
    await page.getByTestId("agent-check").click();
    await expect(page.getByTestId("agent-check-state")).toContainText(/Replied in \d+ s/u);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(desktopPins.settingsDialog)).toHaveCount(0);
    await openMyAgent(page);
    await expect(page.getByText("No messages yet.", { exact: true })).toBeVisible();
    await expect(page.getByText("Reply here to check the agent connection.")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("failed agent checks stay readable above Settings and remain in Notices", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-settings-failure-e2e");
    await seedRunnerSettings(temp, "silent-fail");
    desktop = await launchDesktopApp({ workspace: temp, env: await installFakeAgentTools(temp) });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await openSettings(page);
    await page.getByTestId(settingsNavPin("agents")).click();
    await page.getByTestId("agent-row").click();
    await page.getByTestId("agent-check").click();
    await expect(page.getByTestId("agent-check-state")).toContainText("Did not reply");
    const message = "The agent Nova did not reply to the check.";
    const reason = "The agent exited before replying to the test.";
    const toast = page.getByTestId("workspace-shell-error");
    await expect(toast).toContainText(message);
    const settings = page.getByTestId(desktopPins.settingsDialog);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      await expect.poll(() => hitAtCenter(toast)).toBe("toast");
      await expect(settings).toBeVisible();
      if (process.env.UI_AUDIT_SHOT_DIR) {
        await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `runner-test-error-${theme}.png`),
        });
      }
    }
    // Keep both clears inside the copy/read span.
    await holdSystemClipboard(test.info(), async (remainingMs) => {
      await desktop!.app.evaluate(({ clipboard }) => clipboard.clear());
      try {
        await page.getByTestId("workspace-shell-error-details").click({ timeout: remainingMs() });
        await page
          .getByTestId("workspace-shell-error-details-copy")
          .click({ timeout: remainingMs() });
        await expect
          .poll(() => desktop!.app.evaluate(({ clipboard }) => clipboard.readText()), {
            timeout: remainingMs(),
          })
          .toContain(reason);
      } finally {
        await desktop!.app.evaluate(({ clipboard }) => clipboard.clear()).catch(() => undefined);
      }
    });
    await expect(settings).toBeVisible();
    await page.getByRole("button", { name: "Dismiss workspace error" }).click();
    await expect(toast).toHaveCount(0);
    await expect(settings).toBeVisible();
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(settings).toHaveCount(0);
    await page.getByTestId("notice-center-toggle").click();
    await expect(page.getByTestId("notice-center")).toContainText(message);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
