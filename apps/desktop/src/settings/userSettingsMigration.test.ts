import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_USER_SETTINGS } from "./userSettings";
import {
  readUserSettingsFile,
  USER_SETTINGS_FILE,
  writeUserSettingsFile,
} from "./userSettingsStore";
import { testAgent } from "../testing/agentSettings";
import { createTestScratch } from "../workspaces/testTemp";

describe("version 1 settings", () => {
  it("reads the file 145.1 writes for an agent added with Claude Code", async () => {
    const root = await createTestScratch("dohc-settings-145-1-");
    await writeFile(
      join(root, USER_SETTINGS_FILE),
      JSON.stringify(
        {
          version: 1,
          profile: { agentName: "Nova", preferredName: "Sam" },
          appearance: {
            themeMode: "system",
            zoomLevel: 0,
            accentColor: null,
            yourColor: "teal",
            yourAgentColor: "plum",
          },
          editor: { fontFamily: "sans", fontSize: 15, lineWrap: true, spellcheck: true },
          runner: {
            command: "",
            enabled: true,
            timeoutMinutes: 45,
            profile: { tool: "claude", executable: "C:\\Tools\\claude.CMD" },
          },
          sidebar: { order: [], hidden: [], pinnedApps: {} },
          privacy: { usageReports: true, errorReports: true },
        },
        null,
        2,
      ),
    );
    const read = await readUserSettingsFile(root);
    expect(read.ignored ?? []).toEqual([]);
    expect(read.agentProblems ?? []).toEqual([]);
    expect(read.settings.profile).toEqual({ preferredName: "Sam" });
    expect(read.settings.appearance.yourColor).toBe("teal");
    expect(read.settings.sidebar).toEqual(DEFAULT_USER_SETTINGS.sidebar);
    expect(read.settings.agents).toEqual({
      default: {
        name: "Nova",
        hue: "plum",
        launch: { tool: "claude", executable: "C:\\Tools\\claude.CMD" },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 45,
        nameBeforeMigration: "Nova",
      },
    });
  });

  it("reads a version 1 file as version 2 and writes version 2 on the first save", async () => {
    const root = await createTestScratch("dohc-settings-migration-");
    const path = join(root, USER_SETTINGS_FILE);
    const version1 = JSON.stringify({
      version: 1,
      profile: { agentName: "Nova" },
      appearance: { themeMode: "dark", yourAgentColor: "rose" },
      runner: { enabled: true, command: "agent run", timeoutMinutes: 30 },
      sidebar: { order: ["history", "explorer"], hidden: { malformed: true }, pinnedApps: {} },
      wallpaper: "teal",
    });
    await writeFile(path, version1);
    const read = await readUserSettingsFile(root);
    expect(read.settings.agents).toEqual({
      default: testAgent({
        name: "Nova",
        hue: "rose",
        launch: { command: "agent run" },
        nameBeforeMigration: "Nova",
      }),
    });
    expect(read.ignored).toEqual([{ key: "wallpaper", reason: "unknown" }]);
    expect(await readFile(path, "utf8")).toBe(version1);

    await writeUserSettingsFile(
      root,
      { ...read.settings, editor: { ...read.settings.editor, fontSize: 16 } },
      read.settings,
    );
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      version: 2,
      profile: {},
      appearance: { themeMode: "dark" },
      agents: {
        default: {
          name: "Nova",
          hue: "rose",
          launch: { command: "agent run" },
          enabled: true,
          changesFiles: true,
          timeoutMinutes: 30,
          nameBeforeMigration: "Nova",
        },
      },
      editor: { fontSize: 16 },
      sidebar: { order: ["history", "explorer"], hidden: { malformed: true }, pinnedApps: {} },
      wallpaper: "teal",
    });
  });
});

it("reads a file without a version the way version 1 did", async () => {
  const root = await createTestScratch("dohc-settings-migration-");
  await writeFile(
    join(root, USER_SETTINGS_FILE),
    JSON.stringify({
      profile: { agentName: "Nova" },
      runner: { enabled: true, command: "agent run", timeoutMinutes: 30 },
    }),
  );
  const read = await readUserSettingsFile(root);
  expect(read.ignored ?? []).toEqual([]);
  expect(read.settings.agents).toEqual({
    default: testAgent({
      name: "Nova",
      launch: { command: "agent run" },
      nameBeforeMigration: "Nova",
    }),
  });
});

describe("an agent entry dohc cannot use", () => {
  it("turns off only that agent, and keeps its id, its name, its place and what is wrong", async () => {
    const root = await createTestScratch("dohc-settings-agents-");
    await writeFile(
      join(root, USER_SETTINGS_FILE),
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        agents: {
          default: testAgent({ name: "Nova" }),
          "agent-hue": { ...testAgent({ name: "Atlas" }), hue: "green" },
          "Agent B": testAgent({ name: "Bee" }),
          "agent-same": testAgent({ name: " nova " }),
          "agent-list": ["not", "an", "agent"],
          "dohc-mcp": testAgent({ name: "Mick" }),
        },
      }),
    );
    const read = await readUserSettingsFile(root);
    expect(Object.keys(read.settings.agents)).toEqual(["default"]);
    expect(read.agentProblems).toEqual([
      {
        id: "agent-hue",
        name: "Atlas",
        position: 1,
        problem: expect.stringMatching(/^`hue` must be one of: /),
      },
      {
        id: "Agent B",
        name: "Bee",
        hue: "olive",
        position: 2,
        problem:
          "An agent's id is up to 64 lowercase letters, digits and single dashes, starting with a letter and not ending with a dash.",
      },
      {
        id: "agent-same",
        name: "nova",
        hue: "olive",
        position: 3,
        problem: "Another agent has this name.",
      },
      {
        id: "agent-list",
        position: 4,
        problem: "This entry must be an object, like the other agents.",
      },
      {
        id: "dohc-mcp",
        name: "Mick",
        hue: "olive",
        position: 5,
        problem: "dohc-mcp stands for agents that give no name. Give this agent another id.",
      },
    ]);
  });
});
