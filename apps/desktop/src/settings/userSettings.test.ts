import { readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentsSettings,
  DEFAULT_USER_SETTINGS,
  DesktopUserSettings,
  AgentColors,
  forwardingAgents,
  agentIdsToWake,
  agentYouRun,
} from "./userSettings";
import {
  MAX_USER_SETTINGS_FILE_BYTES,
  orderUserSettingsAgents,
  readCachedUserSettingsFile,
  readUserSettingsFile,
  reloadUserSettingsFile,
  replaceUserSettingsFile,
  USER_SETTINGS_FILE,
  writeUserSettingsFile,
} from "./userSettingsStore";

import { settingsWithAgent, testAgent } from "../testing/agentSettings";
import { createTestScratch } from "../workspaces/testTemp";

// A file dohc could not use may have turned reports off, or kept run logs longer.
const UNREAD_SETTINGS = {
  ...DEFAULT_USER_SETTINGS,
  privacy: { usageReports: false, errorReports: false },
  agentRunLogs: { keepDays: "forever" as const },
};

describe("desktop user settings model", () => {
  it("rejects missing, foreign, or future shapes", () => {
    expect(DesktopUserSettings.safeParse(null).success).toBe(false);
    expect(DesktopUserSettings.safeParse({ version: 3 }).success).toBe(false);
    expect(DesktopUserSettings.safeParse({ version: 2, token: "secret" }).success).toBe(false);
  });

  it("rejects removed sections instead of keeping a dual schema", () => {
    for (const removed of [
      { general: { launchBehavior: "recent" } },
      { notifications: { updates: true, agentRuns: true } },
    ]) {
      const obsolete = {
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" as const },
        ...removed,
      };
      expect(DesktopUserSettings.safeParse(obsolete).success).toBe(false);
    }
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

  it("wakes a DM's agent unless you run it or it is a personal agent", () => {
    const { launch: _launch, ...terminal } = testAgent({ name: "Terminal", enabled: false });
    const settings = {
      agents: {
        default: testAgent({ name: "Nova" }),
        codex: testAgent({ name: "Codex", enabled: false }),
        terminal,
      },
    };
    expect(agentIdsToWake(settings, "hello", "codex")).toEqual(["codex"]);
    expect(agentIdsToWake(settings, "hello", "elsewhere")).toEqual(["elsewhere"]);
    expect(agentIdsToWake(settings, "hello @Terminal", "terminal")).toEqual([]);
    expect(agentIdsToWake(settings, "hello", "p-a1b2")).toEqual([]);
    expect(agentIdsToWake(settings, "@Nova and @Codex", "default")).toEqual(["default", "codex"]);
    expect(agentIdsToWake(settings, "@Nova", "terminal")).toEqual(["default"]);
    expect(agentIdsToWake(settings, "Friday", null, "codex")).toEqual(["codex"]);
    expect(agentIdsToWake(settings, "@Codex, Friday", null, "codex")).toEqual(["codex"]);
    expect(agentIdsToWake(settings, "@Codex", null, "default", "codex", "terminal")).toEqual([
      "codex",
      "default",
    ]);
    expect(agentIdsToWake(settings, "Friday", null, "terminal")).toEqual([]);
    expect(agentIdsToWake(settings, "Friday", null, "elsewhere")).toEqual([]);
  });

  it("forwards a workspace's messages to each agent that is on, has a thread, and serves it", () => {
    const { launch: _launch, ...unlaunched } = testAgent();
    const thread = (id: string) => ({ thread: { tool: "t3-code" as const, id } });
    const agents = AgentsSettings.parse({
      chief: {
        ...unlaunched,
        name: "Chief",
        enabled: true,
        ...thread("t-1"),
        workspaces: ["ws-1", "ws-2"],
      },
      paused: {
        ...unlaunched,
        name: "Paused",
        enabled: false,
        ...thread("t-2"),
        workspaces: ["ws-1"],
      },
      elsewhere: {
        ...unlaunched,
        name: "Elsewhere",
        enabled: true,
        ...thread("t-3"),
        workspaces: ["ws-2"],
      },
      nowhere: { ...unlaunched, name: "Nowhere", enabled: true, ...thread("t-4") },
      started: testAgent({ name: "Started", enabled: true }),
      connected: { ...unlaunched, name: "Connected", enabled: false },
    });

    expect(forwardingAgents({ agents }, "ws-1").map(({ id }) => id)).toEqual(["chief"]);
    expect(forwardingAgents({ agents }, "ws-2").map(({ id }) => id)).toEqual([
      "chief",
      "elsewhere",
    ]);
    // An agent with a thread posts as itself, like any agent dohc does not start.
    expect(agentYouRun({ agents }, "chief")?.name).toBe("Chief");
    expect(agentIdsToWake({ agents }, "@Chief hello", "chief")).toEqual([]);
  });
});

describe("desktop user settings store", () => {
  it("round-trips pretty JSON through the user settings file", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" as const },
    };
    await replaceUserSettingsFile(root, settings);
    expect(await readUserSettingsFile(root)).toEqual({
      settings,
      source: "stored",
    });
    const raw = await readFile(join(root, USER_SETTINGS_FILE), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
  });

  it("corrupt, unsupported, and oversized files recover to defaults", async () => {
    const corrupt = await createTestScratch("dohc-user-settings-");
    await writeFile(join(corrupt, USER_SETTINGS_FILE), "{not json");
    expect(await readUserSettingsFile(corrupt)).toMatchObject({
      settings: UNREAD_SETTINGS,
      source: "recovered",
    });

    const future = await createTestScratch("dohc-user-settings-");
    await writeFile(join(future, USER_SETTINGS_FILE), JSON.stringify({ version: 3 }));
    expect(await readUserSettingsFile(future)).toMatchObject({
      settings: UNREAD_SETTINGS,
      source: "recovered",
    });

    const huge = await createTestScratch("dohc-user-settings-");
    await writeFile(
      join(huge, USER_SETTINGS_FILE),
      JSON.stringify({ padding: "x".repeat(MAX_USER_SETTINGS_FILE_BYTES) }),
    );
    expect(await readUserSettingsFile(huge)).toMatchObject({
      settings: UNREAD_SETTINGS,
      source: "recovered",
    });
  });

  it("turns off only an unknown key or a key with a value dohc cannot use", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    await writeFile(
      join(root, USER_SETTINGS_FILE),
      JSON.stringify({
        appearance: { themeMode: "dark", zoomLevel: 9 },
        editor: { fontSize: 18, lineWrap: "yes" },
        wallpaper: "teal",
      }),
    );
    expect(await readUserSettingsFile(root)).toEqual({
      settings: {
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" },
        editor: { ...DEFAULT_USER_SETTINGS.editor, fontSize: 18 },
      },
      source: "stored",
      ignored: [
        { key: "appearance.zoomLevel", reason: "invalid" },
        { key: "editor.lineWrap", reason: "invalid" },
        { key: "wallpaper", reason: "unknown" },
      ],
    });
  });

  it("drops the retired direct message switch without reporting it", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    await writeFile(
      join(root, USER_SETTINGS_FILE),
      JSON.stringify({ version: 2, allowDirectMessageTools: true }),
    );
    expect(await readUserSettingsFile(root)).toEqual({
      settings: DEFAULT_USER_SETTINGS,
      source: "stored",
    });
  });

  it("saves only what changed, so keys dohc does not use stay in the file", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    await writeFile(
      path,
      JSON.stringify({
        appearance: { themeMode: "dark" },
        editor: { fontSize: 99 },
        wallpaper: "teal",
      }),
    );
    const current = await readUserSettingsFile(root);
    const saved = await writeUserSettingsFile(
      root,
      {
        ...current.settings,
        appearance: { ...current.settings.appearance, zoomLevel: 2 },
      },
      current.settings,
    );
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      version: 2,
      appearance: { themeMode: "dark", zoomLevel: 2 },
      editor: { fontSize: 99 },
      wallpaper: "teal",
    });
    expect(saved).toEqual({
      settings: {
        ...current.settings,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark", zoomLevel: 2 },
      },
      source: "stored",
      ignored: [
        { key: "editor.fontSize", reason: "invalid" },
        { key: "wallpaper", reason: "unknown" },
      ],
    });
    await writeUserSettingsFile(
      root,
      {
        ...saved.settings,
        editor: { ...saved.settings.editor, fontSize: 16 },
      },
      saved.settings,
    );
    expect(JSON.parse(await readFile(path, "utf8")).editor).toEqual({ fontSize: 16 });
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

  it("refuses to save into an agent entry dohc cannot use, and leaves that entry as written", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    const refusal = `dohc did not save settings. ${path} has an agent "default" that dohc can't use. Fix or remove it in the file, then try again.`;
    const broken = { ...testAgent({ name: "Nova" }), hue: "green" };
    const others = Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`other-${n}`, broken]));
    const agents = { ...others, default: broken };
    await writeFile(path, JSON.stringify({ ...DEFAULT_USER_SETTINGS, agents }));
    const before = await readFile(path, "utf8");
    const seen = await readUserSettingsFile(root);
    expect(seen.agentProblems?.map(({ id }) => id)).not.toContain("default");
    const added = settingsWithAgent({ name: "Atlas" }, seen.settings);
    await expect(writeUserSettingsFile(root, added, seen.settings)).rejects.toThrow(refusal);
    const toggled = settingsWithAgent(
      { ...added.agents.default!, enabled: !added.agents.default!.enabled },
      added,
    );
    await expect(writeUserSettingsFile(root, toggled, added)).rejects.toThrow(refusal);
    expect(await readFile(path, "utf8")).toBe(before);
    await writeUserSettingsFile(
      root,
      { ...seen.settings, editor: { ...seen.settings.editor, fontSize: 16 } },
      seen.settings,
    );
    expect(JSON.parse(await readFile(path, "utf8")).agents).toEqual(agents);

    await writeFile(
      path,
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        agents: { default: testAgent({ name: "Nova" }) },
      }),
    );
    const read = await readUserSettingsFile(root);
    await writeFile(
      path,
      JSON.stringify({ ...DEFAULT_USER_SETTINGS, agents: { default: broken } }),
    );
    const renamed = settingsWithAgent(
      { ...read.settings.agents.default!, name: "Atlas" },
      read.settings,
    );
    await expect(writeUserSettingsFile(root, renamed, read.settings)).rejects.toThrow(refusal);
    expect(JSON.parse(await readFile(path, "utf8")).agents).toEqual({ default: broken });
  });

  it.each([
    ["empty", ""],
    ["zeroed", "\0".repeat(64)],
  ])(
    "saves over a file that is %s, with reports off and every run log kept",
    async (_name, text) => {
      const root = await createTestScratch("dohc-user-settings-");
      const path = join(root, USER_SETTINGS_FILE);
      await writeFile(path, text);

      const read = await readCachedUserSettingsFile(root);
      expect(read.source).toBe("recovered");
      expect(read.warning).toBe(
        `dohc could not use ${path}: it is empty. Change a setting such as the theme to save a new file.`,
      );
      const dark = {
        ...read.settings,
        appearance: { ...read.settings.appearance, themeMode: "dark" as const },
      };
      const saved = await writeUserSettingsFile(root, dark, read.settings);

      expect(saved).toEqual({
        settings: {
          ...UNREAD_SETTINGS,
          appearance: { ...UNREAD_SETTINGS.appearance, themeMode: "dark" },
        },
        source: "stored",
      });
      expect(await readUserSettingsFile(root)).toEqual(saved);
    },
  );

  it("saves the settings in effect when the file is emptied while dohc runs", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    const dark = {
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" as const },
    };
    await writeUserSettingsFile(root, dark, DEFAULT_USER_SETTINGS);
    await writeFile(path, "");
    const emptied = await reloadUserSettingsFile(root);
    expect(emptied).toMatchObject({ settings: dark, source: "recovered" });

    const larger = { ...dark, editor: { ...dark.editor, fontSize: 18 } };
    await writeUserSettingsFile(root, larger, dark);
    expect(await readUserSettingsFile(root)).toEqual({ settings: larger, source: "stored" });
  });

  it("saves a new file when the change matches the settings in effect", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    await writeFile(join(root, USER_SETTINGS_FILE), "");
    const { settings } = await readCachedUserSettingsFile(root);
    await writeUserSettingsFile(root, settings, settings);
    expect(await readUserSettingsFile(root)).toEqual({ settings, source: "stored" });
  });

  it.each([
    [
      "a value it could not use",
      { privacy: { usageReports: "off", errorReports: "off" }, agentRunLogs: { keepDays: "all" } },
      null,
    ],
    ["an edit it could not read", DEFAULT_USER_SETTINGS, '{ "privacy": '],
  ])(
    "keeps reports off and run logs when the file is emptied after %s",
    async (_name, file, edit) => {
      const root = await createTestScratch("dohc-user-settings-");
      const path = join(root, USER_SETTINGS_FILE);
      await writeFile(path, JSON.stringify(file));
      await readCachedUserSettingsFile(root);
      if (edit !== null) {
        await writeFile(path, edit);
        await reloadUserSettingsFile(root);
      }
      await writeFile(path, "");
      const { settings } = (await reloadUserSettingsFile(root))!;
      const larger = { ...settings, editor: { ...settings.editor, fontSize: 18 } };
      const saved = await writeUserSettingsFile(root, larger, settings);
      expect(saved.settings).toMatchObject({
        editor: { fontSize: 18 },
        privacy: UNREAD_SETTINGS.privacy,
        agentRunLogs: UNREAD_SETTINGS.agentRunLogs,
      });
    },
  );

  it("orders agents when the file is emptied while dohc runs", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    const agents = { first: testAgent({ name: "First" }), second: testAgent({ name: "Second" }) };
    await writeFile(path, JSON.stringify({ version: 2, agents }));
    await readCachedUserSettingsFile(root);
    await writeFile(path, "");
    await reloadUserSettingsFile(root);

    const saved = await orderUserSettingsAgents(root, ["second"]);
    expect(Object.keys(saved.settings.agents)).toEqual(["second", "first"]);
    expect(await readUserSettingsFile(root)).toEqual(saved);
  });

  it("keeps reports off when a file it could not use is then emptied", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    await writeFile(path, '{ "privacy": ');
    await readCachedUserSettingsFile(root);
    await writeFile(path, "");
    const { settings } = (await reloadUserSettingsFile(root))!;
    const larger = { ...settings, editor: { ...settings.editor, fontSize: 18 } };
    const saved = await writeUserSettingsFile(root, larger, settings);
    expect(saved.settings.privacy).toEqual(UNREAD_SETTINGS.privacy);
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

  it("reloads a changed file, ignores dohc's own save, and keeps the last settings while the file does not parse", async () => {
    const root = await createTestScratch("dohc-user-settings-");
    const path = join(root, USER_SETTINGS_FILE);
    const dark = {
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "dark" as const },
    };
    await writeUserSettingsFile(root, dark, DEFAULT_USER_SETTINGS);
    expect(await reloadUserSettingsFile(root)).toBeNull();

    await writeFile(path, JSON.stringify({ appearance: { themeMode: "light" } }));
    expect(await reloadUserSettingsFile(root)).toEqual({
      settings: {
        ...DEFAULT_USER_SETTINGS,
        appearance: { ...DEFAULT_USER_SETTINGS.appearance, themeMode: "light" },
      },
      source: "stored",
    });
    expect(await reloadUserSettingsFile(root)).toBeNull();

    await writeFile(path, '{ "appearance": { "themeMode": "da');
    const broken = await reloadUserSettingsFile(root);
    expect(broken).toMatchObject({
      settings: { appearance: { themeMode: "light" } },
      source: "recovered",
      warning: expect.stringContaining(path),
    });
    expect(await readCachedUserSettingsFile(root)).toEqual(broken);

    await writeFile(path, JSON.stringify(dark));
    expect(await reloadUserSettingsFile(root)).toEqual({ settings: dark, source: "stored" });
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
      settings: UNREAD_SETTINGS,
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
