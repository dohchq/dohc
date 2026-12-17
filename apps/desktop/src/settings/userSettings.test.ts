import { readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentsSettings,
  DEFAULT_USER_SETTINGS,
  DesktopUserSettings,
  AgentColors,
  agentIdsToWake,
} from "./userSettings";
import {
  MAX_USER_SETTINGS_FILE_BYTES,
  readUserSettingsFile,
  replaceUserSettingsFile,
  USER_SETTINGS_FILE,
  writeUserSettingsFile,
} from "./userSettingsStore";

import { testAgent } from "../testing/agentSettings";
import { createTestScratch } from "../workspaces/testTemp";

describe("desktop user settings model", () => {
  it("rejects missing, foreign, or future shapes", () => {
    expect(DesktopUserSettings.safeParse(null).success).toBe(false);
    expect(DesktopUserSettings.safeParse({ version: 3 }).success).toBe(false);
    expect(DesktopUserSettings.safeParse({ version: 2, token: "secret" }).success).toBe(false);
  });

  it("validates each agent's name, id and timeout, and keeps names apart", () => {
    const agent = testAgent();
    expect(AgentsSettings.parse({ default: { ...agent, name: "  Nova  " } }).default!.name).toBe(
      "Nova",
    );
    for (const name of ["", "x".repeat(81), "Bad\u0000name"]) {
      expect(AgentsSettings.safeParse({ default: { ...agent, name } }).success, name).toBe(false);
    }
    for (const timeoutMinutes of [0, 1441, 1.5]) {
      expect(AgentsSettings.safeParse({ default: { ...agent, timeoutMinutes } }).success).toBe(
        false,
      );
    }
    for (const id of [
      "Nova",
      "1st",
      "-a",
      "a_b",
      "a".repeat(65),
      "codex-",
      "code--review",
      "p-terminal",
      "p-1",
    ]) {
      expect(AgentsSettings.safeParse({ [id]: agent }).success, id).toBe(false);
    }
    expect(AgentsSettings.safeParse({ planner: agent, p1: { ...agent, name: "P1" } }).success).toBe(
      true,
    );
    expect(
      AgentsSettings.safeParse({ default: { ...agent, launch: { command: " 	 " } } }).success,
    ).toBe(false);
    const { launch: _launch, ...noLaunch } = agent;
    expect(AgentsSettings.safeParse({ default: noLaunch }).success).toBe(false);
    expect(AgentsSettings.safeParse({ default: { ...noLaunch, enabled: false } }).success).toBe(
      true,
    );
    expect(
      AgentsSettings.safeParse({ default: agent, "agent-b": { ...agent, name: " agent " } })
        .success,
    ).toBe(false);
    expect(
      AgentsSettings.safeParse({ "agent-b": { ...agent, nameBeforeMigration: "Nova" } }).success,
    ).toBe(false);
    // Names that differ only in case or spaces look the same in a chat.
    for (const [first, second] of [
      ["Nova Bee", "nova  bee"],
      ["Claude Code", "ClaudeCode"],
    ]) {
      expect(
        AgentsSettings.safeParse({
          default: { ...agent, name: first },
          "agent-b": { ...agent, name: second },
        }).success,
        second,
      ).toBe(false);
    }
    // The default agent's old messages carry its old name, so nobody else takes it.
    for (const name of ["Nova", "No va"]) {
      expect(
        AgentsSettings.safeParse({
          default: { ...agent, name: "Atlas", nameBeforeMigration: "Nova" },
          "agent-b": { ...agent, name },
        }).success,
        name,
      ).toBe(false);
    }
    expect(
      AgentsSettings.safeParse({ default: { ...agent, name: "Nova", nameBeforeMigration: "Nova" } })
        .success,
    ).toBe(true);
  });

  it("wakes each agent dohc can start that a message names, by its name without spaces, outside code", () => {
    const { launch: _launch, ...unset } = testAgent({ name: "Scout", enabled: false });
    const settings = {
      agents: {
        default: testAgent({ name: "Nova" }),
        "claude-code": testAgent({ name: "Claude Code" }),
        codex: testAgent({ name: "Codex", enabled: false }),
        scout: unset,
      },
    };
    expect(agentIdsToWake(settings, "@nova and @claudecode, then @CODEX", null)).toEqual([
      "default",
      "claude-code",
      "codex",
    ]);
    expect(agentIdsToWake(settings, "@Scout `@Nova` @agent", null)).toEqual([]);
    expect(agentIdsToWake(settings, "Claude Code, please", null)).toEqual([]);
  });
});

describe("desktop user settings store", () => {
  it("corrupt, unsupported, and oversized files recover to defaults", async () => {
    const corrupt = await createTestScratch("dohc-user-settings-");
    await writeFile(join(corrupt, USER_SETTINGS_FILE), "{not json");
    expect(await readUserSettingsFile(corrupt)).toMatchObject({
      settings: DEFAULT_USER_SETTINGS,
      source: "recovered",
    });

    const future = await createTestScratch("dohc-user-settings-");
    await writeFile(join(future, USER_SETTINGS_FILE), JSON.stringify({ version: 3 }));
    expect(await readUserSettingsFile(future)).toMatchObject({
      settings: DEFAULT_USER_SETTINGS,
      source: "recovered",
    });

    const huge = await createTestScratch("dohc-user-settings-");
    await writeFile(
      join(huge, USER_SETTINGS_FILE),
      JSON.stringify({ padding: "x".repeat(MAX_USER_SETTINGS_FILE_BYTES) }),
    );
    expect(await readUserSettingsFile(huge)).toMatchObject({
      settings: DEFAULT_USER_SETTINGS,
      source: "recovered",
    });
  });

  it("keeps an edit made in the file after the caller read it", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    await replaceUserSettingsFile(root, DEFAULT_USER_SETTINGS);
    const seen = (await readUserSettingsFile(root)).settings;
    await writeFile(
      path,
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" },
      }),
    );
    const saved = await writeUserSettingsFile(
      root,
      {
        ...seen,
        appearance: { ...seen.appearance, zoomLevel: 1 },
      },
      seen,
    );
    expect(saved.settings.appearance).toEqual({
      ...DEFAULT_USER_SETTINGS.appearance,
      themeMode: "dark",
      zoomLevel: 1,
    });
  });

  it("refuses to save over a file dohc cannot use, and reset replaces it", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    await writeFile(path, '{ "appearance": ');
    await expect(
      writeUserSettingsFile(root, DEFAULT_USER_SETTINGS, DEFAULT_USER_SETTINGS),
    ).rejects.toThrow(
      `dohc did not save settings. dohc could not use ${path}: it is not valid JSON. Fix the file, then try again.`,
    );
    expect(await readFile(path, "utf8")).toBe('{ "appearance": ');
    await replaceUserSettingsFile(root, DEFAULT_USER_SETTINGS);
    expect(await readUserSettingsFile(root)).toEqual({
      settings: DEFAULT_USER_SETTINGS,
      source: "stored",
    });
  });

  it("refuses to read a symlinked user settings file", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const outside = await createTestScratch("dohc-user-settings-");
    await replaceUserSettingsFile(root, DEFAULT_USER_SETTINGS);
    const outsideSettings = join(outside, USER_SETTINGS_FILE);
    await writeFile(
      outsideSettings,
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" },
      }),
    );
    await unlink(join(root, USER_SETTINGS_FILE));
    await symlink(outsideSettings, join(root, USER_SETTINGS_FILE));

    expect(await readUserSettingsFile(root)).toMatchObject({
      settings: DEFAULT_USER_SETTINGS,
      source: "recovered",
    });
  });
});

describe("private agent colour storage", () => {
  it("bounds the map and each UTF-8 key", () => {
    expect(
      AgentColors.safeParse(
        Object.fromEntries(Array.from({ length: 256 }, (_, n) => [String(n), "blue"])),
      ).success,
    ).toBe(true);
    expect(
      AgentColors.safeParse(
        Object.fromEntries(Array.from({ length: 257 }, (_, n) => [String(n), "blue"])),
      ).success,
    ).toBe(false);
    expect(AgentColors.safeParse({ ["é".repeat(1024)]: "blue" }).success).toBe(true);
    expect(AgentColors.safeParse({ ["é".repeat(1025)]: "blue" }).success).toBe(false);
    expect(AgentColors.safeParse({ agent: "olive" }).success).toBe(false);
  });
});
