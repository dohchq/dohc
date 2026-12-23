import { expect, type Locator, type Page } from "@playwright/test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../../src/settings/userSettingsStore";
import { AGENT_TOOLS } from "../../src/agents/agentToolCatalog";
import { desktopRoot, testSearchPath } from "./desktopApp";
import { createCanvas, type TempWorkspace } from "./workspace";

export async function installFakeAgentTools(
  temp: Pick<TempWorkspace, "baseDir">,
): Promise<NodeJS.ProcessEnv> {
  const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
  const bin = join(temp.baseDir, "agent tools");
  await mkdir(bin);
  // A fake for every tool, so detection never reaches one installed in a
  // folder it always searches, such as /opt/homebrew/bin.
  for (const { id, command } of AGENT_TOOLS) {
    const executable = join(bin, `${command}${process.platform === "win32" ? ".cmd" : ""}`);
    await writeFile(
      executable,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${fakeRunner}" profile-${id} %*\r\n`
        : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${fakeRunner.replaceAll("'", "'\\''")}' profile-${id} "$@"\n`,
    );
    await chmod(executable, 0o755);
  }
  const path = `${bin}${delimiter}${testSearchPath}`;
  return { PATH: path, Path: path };
}

export async function askInRoom(room: Locator, name = "Nova") {
  await room.getByRole("button", { name: "Add to message" }).click();
  await room
    .page()
    .getByTestId("canvas-attachment-menu")
    .getByText(`Ask ${name} in Room`, { exact: true })
    .click();
  await expect(room.getByText(`${name} will reply`, { exact: true })).toBeVisible();
}

export async function openAgentRoom(page: Page, name: string | null = "Nova"): Promise<Locator> {
  await createCanvas(page);
  const room = page.locator("[data-current-canvas] [data-canvas-room]");
  if (name) await askInRoom(room, name);
  return room;
}

export async function installPrivateAgent(temp: TempWorkspace) {
  const env = await installFakeAgentTools(temp);
  const executable = join(
    temp.baseDir,
    "agent tools",
    process.platform === "win32" ? "claude.cmd" : "claude",
  );
  const settings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    profile: { preferredName: "Sam" },
    agents: {
      default: {
        name: "Nova",
        hue: "olive",
        launch: { tool: "claude", executable },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 1,
      },
    },
  };
  await writeFile(join(temp.homeDir, USER_SETTINGS_FILE), JSON.stringify(settings));
  // The fake writes each private question it runs here.
  return { ...env, FAKE_RUNNER_ASKS: join(temp.baseDir, "private-asks.jsonl") };
}
