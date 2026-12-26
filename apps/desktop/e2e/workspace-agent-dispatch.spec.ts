import { holdSystemClipboard } from "./helpers/systemClipboard";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { canonicalWorkspaceRoot } from "../src/workspaces/createWorkspaceFolder";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import {
  installFakeAgentTools,
  installPrivateAgent,
  askInRoom,
  openAgentRoom,
} from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  type TempWorkspace,
  openCanvasSettings,
  closeSettingsIfOpen,
  createCanvas,
  waitForWorkspaceReady,
} from "./helpers/workspace";

const REPORT = "done: checked the exports";
const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");

test("Agents in Settings leaves Room posts untargeted, each installed tool replies to Check, and a mention dispatches", async () => {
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
    const page = desktop.page;
    await createCanvas(page);
    const room = page.locator("[data-current-canvas] [data-canvas-room]");
    const settings = page.getByRole("dialog", { name: "Agents", exact: true });
    const sheet = page.getByTestId("agent-add-sheet");
    for (const [tool, name] of [
      ["claude", "Ada"],
      ["codex", "Nova"],
    ] as const) {
      await (await openCanvasSettings(page)).getByRole("button", { name: "Agents" }).click();
      await settings.getByTestId("agent-add").click();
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
      const checkState = settings.getByTestId("agent-check-state");
      await expect(checkState).toContainText(/Replied in \d+ s/u);
      // Close on the Agents page goes back to Settings, which closes in turn.
      await settings.getByRole("button", { name: "Close", exact: true }).click();
      await expect(settings).toHaveCount(0);
      await closeSettingsIfOpen(page);
    }
    // With no Room agent, only a mention asks an agent, as in a group.
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("@Nova check the exports");
    await composer.press("Enter");
    const reports = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reports).toHaveCount(1);

    // The Codex run's log starts with the thread's id, not with its prompt,
    // which holds the whole chat.
    const details = await openRunDetails(page, reports.first());
    const log = await readFile(
      (await details.getByTestId("chats-run-log-path").textContent())!,
      "utf8",
    );
    expect(log).toContain('"type":"thread.started"');
    expect(log).not.toContain("check the exports");

    await composer.fill("@Ada Make the hello app");
    await composer.press("Enter");
    await expect(reports).toHaveCount(2);
    expect(await readFile(join(temp.rootPath, "apps/hello/src/App.tsx"), "utf8")).toContain(
      "<h1>Hello</h1>",
    );
    // A Room keeps its own session for each agent, so both start one here;
    // Ada's picked conversation stays where Settings shows it.
    expect(
      (await readFile(sessions, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      { tool: "codex", flag: "new" },
      { tool: "claude", flag: "--session-id", sessionId: expect.any(String) },
    ]);
    expect(await readFile(sessions, "utf8")).not.toContain(picked);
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

test("picking the agent in a Room message says it runs when you send, and the offer leaves after the send", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-offer-e2e");
    const command = await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    // With no Room agent, only a mention asks an agent, as in a group.
    const room = await openAgentRoom(page, null);

    const composer = room.getByTestId("chats-lane-composer");
    await composer.pressSequentially("@Nova");
    await room
      .locator('[data-testid="chats-lane-mention-option"][data-candidate-id="agent:default"]')
      .click();
    // The Room's offer names the agent; it does not read whether a run is
    // live, so it says nothing about when the agent runs.
    const offer = room.getByTestId("composer-agent-offer");
    await expect(offer).toBeVisible();
    await expect(offer).toContainText("Nova");

    await composer.pressSequentially("check the exports");
    await composer.press("Enter");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    await expect(room.getByTestId("composer-agent-offer")).toHaveCount(0);
    // The reply lands before its run ends; the exit code comes with the end.
    await expect(room.getByTestId("chats-lane-stop-agent-run")).toHaveCount(0);

    const details = await openRunDetails(page, reply);
    await expect(details.getByTestId("chats-run-command")).toHaveText(command);
    await expect(details.getByTestId("chats-run-id")).not.toBeEmpty();
    await expect(details.getByTestId("chats-run-exit-code")).toHaveText("0");
    expect(await details.evaluate((group) => group.scrollWidth <= group.clientWidth)).toBe(true);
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
    const room = await openAgentRoom(desktop.page);

    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");

    const agentReplies = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(agentReplies).toHaveCount(1);
    await expect(agentReplies.first().getByTestId("chats-lane-agent-badge")).toHaveText("Agent");

    // A second committed human message is a second ledger trigger. The same
    // report arriving again, in the same conversation, proves the first
    // trigger was durably acked rather than accidentally replayed.
    await askInRoom(room);
    await composer.fill("also audit the export totals");
    await composer.press("Enter");
    await expect(agentReplies).toHaveCount(2);
    await expect(room.getByTestId("chats-lane-message")).toHaveCount(4);
    await expect(agentReplies.nth(1).getByTestId("chats-lane-agent-badge")).toHaveText("Agent");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Stop in the Room ends its agent's live run and returns to the composer", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-stop-e2e");
    // The runner holds until dohc ends its run, so Stop stays until pressed.
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const room = await openAgentRoom(desktop.page);

    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("keep working");
    await composer.press("Enter");
    const stop = room.getByTestId("chats-lane-stop-agent-run");
    await expect(stop).toBeVisible();

    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(composer).toBeFocused();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Resume and Stop in a paused Room start and end its agent's run", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-dispatch-post-stop-e2e");
    // The runner holds until dohc ends its run, so Stop stays until pressed.
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);

    // Agent replies wait while paused, so the message's run stays queued.
    await setDispatchPaused(page, true);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("keep working");
    await composer.press("Enter");
    const resume = room.getByTestId("chats-lane-resume-computer-dispatch");
    await expect(resume).toBeVisible();

    await resume.click();
    const stop = room.getByTestId("chats-lane-stop-agent-run");
    await expect(stop).toBeVisible();
    await expect(resume).toHaveCount(0);

    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(room.getByTestId("chats-lane-dispatch-status")).toHaveCount(0);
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
    const room = await openAgentRoom(desktop.page);

    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");
    await expect(room.getByTestId("chats-lane-message").filter({ hasText: REPORT })).toHaveCount(1);

    const thumbs = room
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

test("an agent's reply in Notices opens its Room at the reply, washed and focused", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const workspaceId = "agent-dispatch-notice-open-e2e";

  try {
    await seedWorkspaceManifest(temp, workspaceId);
    await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    const room = await openAgentRoom(page);
    const current = page.locator("[data-current-canvas]");
    const asked = (await current.getAttribute("data-current-canvas"))!;

    // The first reply lands while its Room is on screen. Its run's notice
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
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("audit the projections");
    await composer.press("Enter");
    const agentReplies = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(agentReplies).toHaveCount(1);
    await expect
      .poll(
        () => runNotices.evaluate(async (state) => state.arrived && (await state.listed()) === 0),
        { timeout: 30_000 },
      )
      .toBe(true);
    await runNotices.evaluate((state) => state.stop());
    // Move the view off the Room. The canvas keeps that view when the person comes back.
    await page.locator("[data-current-canvas] .cv-stage").dispatchEvent("wheel", { deltaX: -3000 });
    await expect(composer).not.toBeInViewport();

    // Ask again from another canvas, so the reply arrives as a notice.
    await createCanvas(page);
    await expect(current).not.toHaveAttribute("data-current-canvas", asked);
    await expect(room.getByTestId("chats-lane-message")).toHaveCount(0);
    await page.evaluate(async (workspaceId) => {
      const api = (
        window as unknown as {
          dohcDesktop: {
            listChatChannels(payload: {
              workspaceId: string;
            }): Promise<{ channels: Array<{ id: string }> }>;
            listChannelThreads(payload: {
              workspaceId: string;
              channelId: string;
              lane: "chat";
            }): Promise<{
              threads: Array<{ id: string; openingMessage?: { bodySnippet: string } }>;
            }>;
            sendChatMessage(payload: {
              workspaceId: string;
              threadId: string;
              body: string;
              targetAgentId: string;
            }): Promise<unknown>;
          };
        }
      ).dohcDesktop;
      const { channels } = await api.listChatChannels({ workspaceId });
      for (const channel of channels) {
        const { threads } = await api.listChannelThreads({
          workspaceId,
          channelId: channel.id,
          lane: "chat",
        });
        const conversation = threads.find((thread) =>
          thread.openingMessage?.bodySnippet.includes("audit the projections"),
        );
        if (!conversation) continue;
        // As the Room's composer sends it, asking the Room's agent.
        await api.sendChatMessage({
          workspaceId,
          threadId: conversation.id,
          body: "also audit the export totals",
          targetAgentId: "default",
        });
        return;
      }
      throw new Error("the Room has no conversation");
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
    await expect(current).toHaveAttribute("data-current-canvas", asked);
    const landed = room.locator('[data-testid="chats-lane-message"].dohc-target-flash');
    await expect(landed).toHaveCount(1);
    await expect(landed).toContainText(REPORT);
    await expect(landed).toBeInViewport();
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

test("a Notice about a Room message in another workspace opens that Room at the message", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  const other = await createSiblingWorkspaceDir(temp, "workspace-b");
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let relay: SyncRelayHandle | null = null;
  const owner = "notice-other-workspace-owner";
  const token = `test:${owner}`;
  const synced = "notice-other-workspace-a";
  try {
    relay = await spawnSyncRelay({ dbPath: join(temp.baseDir, "relay", "relay.sqlite") });
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: synced }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(temp, synced);
    await seedWorkspaceManifest(other, "notice-other-workspace-b");
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId: synced,
        rootPath: temp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: owner },
      },
      { workspaceId: "notice-other-workspace-b", rootPath: other.rootPath },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: owner,
      token,
    });
    await seedRunnerSettings(temp, "report");
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    const room = await openAgentRoom(page);
    const current = page.locator("[data-current-canvas]");
    const asked = (await current.getAttribute("data-current-canvas"))!;
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("plan the Saturday walk");
    await composer.press("Enter");
    const reply = room.getByTestId("chats-lane-message").filter({ hasText: REPORT });
    await expect(reply).toHaveCount(1);
    const message = (await reply.getAttribute("data-message-id"))!;
    const thread = await page.evaluate(async (workspaceId) => {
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
            }): Promise<{
              threads: Array<{ id: string; openingMessage?: { bodySnippet: string } }>;
            }>;
          };
        }
      ).dohcDesktop;
      for (const channel of (await api.listChatChannels({ workspaceId })).channels) {
        if (channel.kind === "dm") continue;
        const { threads } = await api.listChannelThreads({
          workspaceId,
          channelId: channel.id,
          lane: "chat",
        });
        const found = threads.find((candidate) =>
          candidate.openingMessage?.bodySnippet.includes("Saturday walk"),
        );
        if (found) return found.id;
      }
      throw new Error("the Room has no conversation");
    }, synced);
    // Move the view off the Room. The canvas keeps that view when the person comes back.
    await page.locator("[data-current-canvas] .cv-stage").dispatchEvent("wheel", { deltaX: -3000 });
    await expect(composer).not.toBeInViewport();

    // In the other workspace, the account's Notice names the message but not its Room.
    await app.evaluate(({ Menu }, label) => {
      const file = Menu.getApplicationMenu()?.items.find((item) => item.label === "File");
      const recent = file?.submenu?.items.find((item) => item.label === "Open recent");
      recent?.submenu?.items.find((item) => item.label === label)?.click();
    }, basename(other.rootPath));
    await expect(page).toHaveTitle(basename(other.rootPath));
    await waitForWorkspaceReady(page);
    const posted = await fetch(`${relay.baseUrl}/sync/notices`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        noticeId: "walk-mention",
        recipientUserId: owner,
        workspaceId: synced,
        kind: "mention",
        title: "Kit mentioned you",
        body: "Can you plan the Saturday walk?",
        target: { thread, message },
        originInstallId: "another-computer",
      }),
    });
    expect(posted.status).toBe(200);
    // Main reads the account's Notices when a window gains focus.
    await app.evaluate(({ app, BrowserWindow }) =>
      app.emit("browser-window-focus", {}, BrowserWindow.getAllWindows()[0]!),
    );
    await page.getByTestId("notice-center-toggle").click();
    const center = page.getByTestId("notice-center");
    const row = center
      .locator('li[data-testid^="sent-notice-"]')
      .filter({ hasText: "Kit mentioned you" });
    await expect(row).toHaveCount(1, { timeout: 60_000 });
    await row.click();

    await expect(page).toHaveTitle(basename(temp.rootPath));
    await expect(current).toHaveAttribute("data-current-canvas", asked);
    const landed = page.locator(
      '[data-current-canvas] [data-canvas-room] [data-testid="chats-lane-message"].dohc-target-flash',
    );
    await expect(landed).toHaveCount(1);
    await expect(landed).toHaveAttribute("data-message-id", message);
    await expect(landed).toBeInViewport();
  } finally {
    // The relay's database is in the workspace's folder, so it stops first.
    await cleanupDesktopWorkspace(desktop, {
      cleanup: async () => {
        await relay?.stop();
        await temp.cleanup();
      },
    });
  }
});

test("the owner's phone hears an agent start, keep working and end, and how each run ended", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let relay: SyncRelayHandle | null = null;
  const owner = "phone-hears-runs-owner";
  const workspaceId = "phone-hears-runs";
  try {
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      env: { SYNC_RELAY_TEST_COMPUTER_ROUTES: "1" },
    });
    const { baseUrl } = relay;
    const claim = await fetch(`${baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer test:${owner}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(temp, workspaceId);
    await seedWorkspaceRegistry(temp, [
      { workspaceId, rootPath: temp.rootPath, remote: { serverUrl: baseUrl, ownerUserId: owner } },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: baseUrl,
      relayUrl: baseUrl,
      userId: owner,
      token: `test:${owner}`,
    });
    // Nova works until it's stopped. Ada replies.
    await seedRunnerSettings(temp, "hold", join(temp.baseDir, "held-run.json"));
    const file = join(temp.homeDir, USER_SETTINGS_FILE);
    const settings = JSON.parse(await readFile(file, "utf8")) as DesktopUserSettings;
    const nova = settings.agents.default!;
    settings.agents.ada = { ...nova, name: "Ada", launch: { command: runnerCommand("report") } };
    await writeFile(file, JSON.stringify(settings));

    const phone = async <Answer>(path: string): Promise<Answer> => {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: { authorization: `Bearer phone:${owner}` },
      });
      expect(response.status).toBe(200);
      return (await response.json()) as Answer;
    };
    type Runs = {
      digest: string;
      active: Array<{ runId: string; agentName: string; leaseMs: number }>;
    };
    const runs = async (known = "", hold = 0) =>
      (
        await phone<{ runs: Runs }>(
          `/sync/${workspaceId}/ops/wakeChanges?runs=${known}&hold=${hold}`,
        )
      ).runs;
    const results = async () =>
      (
        await phone<{ notices: Array<{ kind: string; runResult?: unknown }> }>(
          "/sync/notices?scope=phone",
        )
      ).notices
        .filter((notice) => notice.kind === "agent-run")
        .map((notice) => notice.runResult);

    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await waitForWorkspaceReady(page);
    const room = await openAgentRoom(page, null);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("@Nova keep working");
    await composer.press("Enter");
    const stop = room.getByTestId("chats-lane-stop-agent-run");
    await expect(stop).toBeVisible();
    await expect
      .poll(async () => (await runs()).active.map((run) => run.agentName), { timeout: 30_000 })
      .toEqual(["Nova"]);
    const working = await runs();

    // Past the first report's 30 s lease, only the heartbeat keeps it there.
    await page.waitForTimeout(33_000);
    expect((await runs()).active).toMatchObject([{ runId: working.active[0]!.runId }]);

    // The read the phone holds open answers once the run stops.
    const ended = runs((await runs()).digest, 25_000);
    await stop.click();
    expect((await ended).active).toEqual([]);
    await expect.poll(results).toEqual([{ outcome: "stopped", askedBy: "owner" }]);

    await composer.fill("@Ada check the exports");
    await composer.press("Enter");
    await expect(room.getByTestId("chats-lane-message").filter({ hasText: REPORT })).toHaveCount(1);
    await expect
      .poll(results, { timeout: 30_000 })
      .toContainEqual({ outcome: "finished", askedBy: "owner" });
    await expect.poll(async () => (await runs()).active).toEqual([]);
  } finally {
    // The relay's database is in the workspace's folder, so it stops first.
    await cleanupDesktopWorkspace(desktop, {
      cleanup: async () => {
        await relay?.stop();
        await temp.cleanup();
      },
    });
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
    const page = desktop.page;
    await openAgentRoom(page);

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
    const page = desktop.page;
    await openAgentRoom(page);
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
    const page = desktop.page;
    await openAgentRoom(page);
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
    await askInRoom(page.locator("[data-current-canvas] [data-canvas-room]"));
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
    const page = desktop.page;
    await openAgentRoom(page);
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
    // The Room shows the thread in place of its conversation.
    const thread = page.getByTestId("chats-lane-thread-panel");
    await expect(thread.getByText("Answered", { exact: true })).toBeVisible();
    await expect(thread.getByText("calling it notes.md")).toHaveCount(1);
    await shoot("open-question-answered");
    await thread.getByRole("button", { name: "Back to the conversation" }).click();
    await expect(question.getByTestId("chats-lane-decision-resolved")).toHaveText("Answered");
    await expect(question.getByTestId("chats-lane-decision-resolve")).toHaveCount(0);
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
    const page = desktop.page;
    await openAgentRoom(page);

    await page.getByTestId("chats-lane-composer").fill("audit the projections");
    await page.getByTestId("chats-lane-composer").press("Enter");

    const words = "Nova did not reply. Its run ended with an error.";
    // A Room asks again with a mention, as in a group.
    const nextStep = "Mention @Nova to ask again.";
    const line = page.getByTestId("chats-lane-run-failed");
    await expect(line.getByRole("status")).toHaveText([words]);
    await expect(page.getByTestId("chats-lane-run-try-again")).toHaveCount(1);
    await expect(line.getByRole("button", { name: "Mention @Nova" })).toHaveCount(0);

    // The failure is a row in Notices. Its chat was on screen, so it posts no
    // toast in a focused window; focus differs between test hosts, so the
    // unit tests check that part. The conversation keeps only what people
    // and the agent wrote, so once the notice is there it still holds one
    // message.
    await page.getByTestId("notice-center-toggle").click();
    // The title names the Room's conversation after what happened.
    const center = page.getByTestId("notice-center");
    const current = page.locator("[data-current-canvas]");
    const noticeTitle = `Nova did not reply in "${await current.getAttribute("aria-label")}"`;
    await expect(center.getByText(noticeTitle, { exact: true })).toBeVisible();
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

    // A run that fails while the person is on another canvas posts a toast.
    // Agent replies wait while paused, so the run starts only once the
    // person has left its Room.
    await panel.getByRole("button", { name: "Back to the conversation" }).click();
    const asked = (await current.getAttribute("data-current-canvas"))!;
    await setDispatchPaused(page, true);
    await askInRoom(current.locator("[data-canvas-room]"));
    await page.getByTestId("chats-lane-composer").fill("check the exports");
    await page.getByTestId("chats-lane-composer").press("Enter");
    const second = messages.filter({ hasText: "check the exports" });
    await expect(second).toHaveCount(1);
    await createCanvas(page);
    await expect(current).not.toHaveAttribute("data-current-canvas", asked);
    await setDispatchPaused(page, false);

    const toasts = page.getByTestId("notice-toasts");
    await expect(toasts).toContainText(noticeTitle);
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
    // The toast leaves the open Room's composer free to type in and send from.
    for (const control of [
      current.getByTestId("chats-lane-composer"),
      current.getByRole("button", { name: "Send message" }),
    ]) {
      expect(
        await control.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            bounds.x + bounds.width / 2,
            bounds.y + bounds.height / 2,
          );
          return hit !== null && element.contains(hit);
        }),
      ).toBe(true);
    }

    await toasts.getByTestId("sent-notice-toast-open").click();
    await expect(current).toHaveAttribute("data-current-canvas", asked);
    const secondLine = second.getByTestId("chats-lane-run-failed");
    await expect(secondLine.getByRole("status")).toHaveText([words]);
    await secondLine.getByTestId("chats-lane-run-try-again").click();
    // In the conversation the next step is a button that starts the mention.
    const mention = secondLine.getByRole("button", { name: "Mention @Nova" });
    await expect(mention).toBeVisible();
    await expect(secondLine.getByRole("status")).toHaveText([words]);
    await expect(current.getByTestId("chats-lane-run-try-again")).toHaveCount(0);
    await mention.click();
    await expect(current.getByTestId("chats-lane-composer")).toHaveValue(/^@Nova\s/u);
    await expect(current.getByTestId("chats-lane-composer")).toBeFocused();
    if (process.env.UI_AUDIT_SHOT_DIR) {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({
          path: join(process.env.UI_AUDIT_SHOT_DIR, `room-run-failed-${theme}.png`),
        });
      }
    }
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

// Opens Run details from a Room message's More menu.
async function openRunDetails(page: Page, message: Locator): Promise<Locator> {
  await message.hover();
  await message.getByTestId("chats-lane-more").click();
  await page.getByTestId("chats-lane-more-run-details").click();
  const details = message.getByTestId("chats-lane-run-details");
  await expect(details).toBeVisible();
  return details;
}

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
    const room = await openAgentRoom(page);
    await (await openCanvasSettings(page)).getByRole("button", { name: "Agents" }).click();
    const agents = page.getByRole("dialog", { name: "Agents", exact: true });
    await agents.getByTestId("agent-row").click();
    await agents.getByTestId("agent-check").click();
    await expect(agents.getByTestId("agent-check-state")).toContainText(/Replied in \d+ s/u);
    await agents.getByRole("button", { name: "Close", exact: true }).click();
    await expect(agents).toHaveCount(0);
    await closeSettingsIfOpen(page);
    // The check posted nowhere: not in the Room, and no conversation with
    // Nova waits in Earlier chats.
    await expect(room.getByTestId("chats-lane-composer")).toBeVisible();
    await expect(room.getByTestId("chats-lane-message")).toHaveCount(0);
    await (await openCanvasSettings(page)).getByRole("button", { name: "Earlier chats" }).click();
    await expect(
      page.getByRole("combobox", { name: "Earlier conversations" }).getByRole("option"),
    ).toHaveText(["Earlier conversations"]);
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
    // Agents live on a canvas.
    await createCanvas(page);
    await (await openCanvasSettings(page)).getByRole("button", { name: "Agents" }).click();
    const settings = page.getByRole("dialog", { name: "Agents", exact: true });
    await page.getByTestId("agent-row").click();
    await page.getByTestId("agent-check").click();
    await expect(page.getByTestId("agent-check-state")).toContainText("Did not reply");
    const message = "The agent Nova did not reply to the check.";
    const reason = "The agent exited before replying to the test.";
    const toast = page.getByTestId("workspace-shell-error");
    await expect(toast).toContainText(message);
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
    // Close on the Agents page goes back to Settings, which closes in turn.
    await settings.getByRole("button", { name: "Close", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await closeSettingsIfOpen(page);
    await page.getByTestId("notice-center-toggle").click();
    await expect(page.getByTestId("notice-center")).toContainText(message);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Ask my agent keeps a Room question and a canvas change out of chat", async () => {
  test.setTimeout(150_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "private-ask-e2e");
    const env = await installPrivateAgent(temp);
    const config = join(temp.baseDir, "claude-settings");
    await mkdir(config);
    desktop = await launchDesktopApp({
      workspace: temp,
      env: { ...env, CLAUDE_CONFIG_DIR: config },
    });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    const room = await openAgentRoom(page, null);
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("We need 20 posters by Friday.");
    await composer.press("Enter");
    const message = room.getByTestId("chats-lane-message");
    await expect(message).toHaveCount(1);
    await composer.fill("I'll check with the printer.");
    await message.hover();
    await message.getByRole("button", { name: "Ask my agent" }).click();
    const ask = page
      .getByRole("dialog", { name: "Ask my agent" })
      .or(room.getByRole("region", { name: "Ask my agent" }));
    await expect(ask.locator("blockquote")).toContainText("20 posters");
    const question = ask.getByRole("textbox", { name: "Question" });
    await question.fill("What should I confirm before I reply?");
    const capture = async (name: string) => {
      if (!process.env.UI_AUDIT_SHOT_DIR) return;
      await mkdir(process.env.UI_AUDIT_SHOT_DIR, { recursive: true });
      await waitForVisibleAnimations(page);
      await page.screenshot({ path: join(process.env.UI_AUDIT_SHOT_DIR, name + ".png") });
    };
    await capture("ask-room");
    await ask.getByRole("button", { name: "Ask Nova" }).click();
    await expect(ask).toContainText("Private answer from claude", { timeout: 45_000 });
    await capture("ask-answer");
    await ask.getByRole("button", { name: "Close private question" }).click();
    await expect(composer).toHaveValue("I'll check with the printer.");
    await expect(message).toHaveCount(1);
    await expect(room).not.toContainText("Private answer");
    await page.getByRole("button", { name: "History", exact: true }).click();
    const history = page.getByRole("dialog", { name: "History", exact: true });
    await history.getByRole("button", { name: "Ask my agent about Layout" }).first().click();
    await expect(ask.locator("blockquote")).toContainText("Layout");
    await ask.getByText("Review quoted details").click();
    await expect(ask.locator("details[open]")).toContainText("canvas.dohc.json");
    await ask.getByText("Review quoted details").click();
    await question.fill("What changed on this canvas?");
    await capture("ask-change");
    await ask.getByRole("button", { name: "Ask Nova" }).click();
    await expect(ask).toContainText("Private answer from claude", { timeout: 45_000 });
    await ask.getByRole("button", { name: "Close private question" }).click();
    await history.getByRole("button", { name: "Close", exact: true }).click();
    await expect(composer).toHaveValue("I'll check with the printer.");
    await expect(message).toHaveCount(1);
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://example.invalid" },
      }),
    );
    await message.hover();
    await message.getByRole("button", { name: "Ask my agent" }).click();
    await expect(ask).toContainText("provider configuration");
    await expect(question).toHaveValue("");
    await question.fill("Check my order");
    await expect(ask.getByRole("button", { name: "Ask Nova" })).toBeDisabled();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
