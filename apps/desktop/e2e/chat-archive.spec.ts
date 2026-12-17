import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { installFakeAgentTools, seedNova } from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openChatsView,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  openCanvasSettings,
  createCanvas,
} from "./helpers/workspace";

const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");

async function shoot(page: Page, path: string): Promise<void> {
  await waitForVisibleAnimations(page);
  await page.screenshot({ path });
}

test("archives a chat from its menu, keeps it archived when a message arrives, and unarchives it", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "chat-archive");
    await seedNova(temp, `node "${fakeRunner.replaceAll('"', '\\"')}" ask`);
    desktop = await launchDesktopApp({ workspace: temp, env: await installFakeAgentTools(temp) });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const panel = await openChatsView(page);

    await expect(panel.getByTestId("chats-my-agent")).toHaveCount(1);

    const group = panel.getByTestId("chats-channel").filter({ hasText: "general" });
    const menu = page.getByTestId("chat-row-menu");
    await group.click({ button: "right" });
    await expect(menu.getByRole("menuitem")).toHaveText(["Add people…", "Archive"]);
    await shoot(page, testInfo.outputPath("group-menu.png"));

    await menu.getByRole("menuitem", { name: "Archive" }).click();
    const toasts = page.getByTestId("notice-toasts");
    await expect(toasts).toContainText("Archived general");
    await expect(group).toHaveCount(0);
    await expect(panel.getByTestId("chats-archived-count")).toHaveText("1");
    await shoot(page, testInfo.outputPath("archive-toast.png"));
    await toasts.getByRole("button", { name: "Undo" }).click();
    await expect(group).toHaveCount(1);
    await expect(panel.getByTestId("chats-archived-toggle")).toHaveCount(0);

    await group.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Archive" }).click();
    await expect(group).toHaveCount(0);
    await waitForCliEndpoint(temp.homeDir);
    await runDohcCli(temp, [
      "chat",
      "post",
      "general",
      "--as-agent",
      "The venue is booked for Friday.",
    ]);
    const toggle = panel.getByTestId("chats-archived-toggle");
    await expect(toggle.getByTestId("chats-archived-unread")).toBeVisible();
    await expect(group).toHaveCount(0);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const archived = panel.getByTestId("chats-archived-list").getByTestId("chats-channel");
    await expect(archived).toHaveText(/general/u);
    await shoot(page, testInfo.outputPath("archived-unread.png"));

    await archived.click();
    const line = page.getByTestId("chats-archived-line");
    await expect(line).toBeVisible();
    await shoot(page, testInfo.outputPath("archived-chat.png"));
    await line.getByTestId("chats-unarchive").click();
    await expect(line).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(group).toHaveCount(1);
    await expect(panel.getByTestId("chats-archived-toggle")).toHaveCount(0);

    const agent = panel.getByTestId("chats-my-agent");
    await agent.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu).toHaveCount(1);
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Agent settings",
      "Turn off",
      "Archive",
      "Remove agent",
    ]);
    await expect(menu.getByRole("menuitem").first()).toBeFocused();
    await shoot(page, testInfo.outputPath("agent-menu-keyboard.png"));
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("asks before removing the agent automations wake, and manages an archived agent in canvas Settings", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "agent-archive");
    const launch = { command: `node "${fakeRunner.replaceAll('"', '\\"')}" ask` };
    const settings: DesktopUserSettings = {
      ...DEFAULT_USER_SETTINGS,
      agents: {
        nova: {
          name: "Nova",
          hue: "olive",
          launch,
          changesFiles: true,
          enabled: true,
          timeoutMinutes: 1,
        },
        scout: {
          name: "Scout",
          hue: "teal",
          launch,
          changesFiles: true,
          enabled: true,
          timeoutMinutes: 1,
        },
      },
    };
    await writeFile(
      join(temp.homeDir, USER_SETTINGS_FILE),
      `${JSON.stringify(settings, null, 2)}\n`,
    );
    desktop = await launchDesktopApp({ workspace: temp, env: await installFakeAgentTools(temp) });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Canvas homes no longer archive chats, but a home may keep one archived
    // from before; Settings still lists and removes it. Archive Scout's chat
    // through the same operation the old chat menu used.
    let scoutChat = "";
    await expect
      .poll(
        async () => {
          const found = await page.evaluate(async () => {
            const api = (
              window as unknown as {
                dohcDesktop: {
                  getWorkspaceRegistry(): Promise<{ workspaces: { workspaceId: string }[] }>;
                  listChatChannels(payload: {
                    workspaceId: string;
                  }): Promise<{ channels: { id: string; kind: string; agentId?: string }[] }>;
                };
              }
            ).dohcDesktop;
            const workspace = (await api.getWorkspaceRegistry()).workspaces[0];
            if (!workspace) return { agents: [] as string[], scout: "" };
            const { channels } = await api.listChatChannels({ workspaceId: workspace.workspaceId });
            const agentChats = channels.filter((channel) => channel.kind === "agent");
            return {
              agents: agentChats
                .flatMap((channel) => (channel.agentId ? [channel.agentId] : []))
                .sort(),
              scout: agentChats.find((channel) => channel.agentId === "scout")?.id ?? "",
            };
          });
          scoutChat = found.scout;
          return found.agents;
        },
        { timeout: 30_000 },
      )
      .toEqual(["nova", "scout"]);

    // Settings lists Agents once the home has a canvas.
    await createCanvas(page);
    const agents = page.getByRole("dialog", { name: "Agents", exact: true });
    await (await openCanvasSettings(page)).getByRole("button", { name: "Agents" }).click();
    await expect(agents.getByTestId("agents").getByTestId("agent-row")).toHaveText([
      /Nova/u,
      /Scout/u,
    ]);
    await agents.getByTestId("agents").getByTestId("agent-row").filter({ hasText: "Nova" }).click();
    await agents.getByTestId("agent-remove").click();
    const confirm = page.getByTestId("remove-agent-dialog");
    await expect(confirm).toContainText("Remove Nova?");
    await expect(confirm).toContainText(
      "Its chat stays in Archived. Automations will wake Scout instead.",
    );
    await shoot(page, testInfo.outputPath("remove-agent-dialog.png"));
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(agents.getByTestId("agent-page")).toHaveAttribute("data-agent-id", "nova");
    await agents.getByTestId("agent-back").click();

    await page.evaluate(async (channelId) => {
      const api = (
        window as unknown as {
          dohcDesktop: {
            getWorkspaceRegistry(): Promise<{ workspaces: { workspaceId: string }[] }>;
            setChatArchived(payload: {
              workspaceId: string;
              channelId: string;
              state: "archived";
            }): Promise<unknown>;
          };
        }
      ).dohcDesktop;
      const workspace = (await api.getWorkspaceRegistry()).workspaces[0]!;
      await api.setChatArchived({
        workspaceId: workspace.workspaceId,
        channelId,
        state: "archived",
      });
    }, scoutChat);
    const archived = agents.getByTestId("agents-archived");
    await expect(archived.getByTestId("agent-row-archived")).toHaveText(/Scout/u);
    await expect(agents.getByTestId("agents").getByTestId("agent-row")).toHaveText([/Nova/u]);
    await shoot(page, testInfo.outputPath("settings-archived-agent.png"));

    await archived.getByRole("button", { name: "Remove Scout" }).click();
    await expect(page.getByTestId("notice-toasts")).toContainText("Removed Scout.");
    const removed = archived.getByTestId("agent-row-removed");
    await expect(removed).toHaveText(/Scout/u);
    await expect(archived.getByTestId("agent-row-archived")).toHaveCount(0);
    await shoot(page, testInfo.outputPath("settings-removed-agent.png"));

    await removed.getByRole("button", { name: "Remove Scout's chat from the list" }).click();
    await expect(page.getByTestId("notice-toasts")).toContainText(
      "Removed Scout's chat from the list.",
    );
    await expect(archived).toHaveCount(0);
    await expect(agents.getByTestId("agents").getByTestId("agent-row")).toHaveText([/Nova/u]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
