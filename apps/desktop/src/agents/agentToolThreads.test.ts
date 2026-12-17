import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import type { ProfileTool } from "./agentToolCatalog";
import { agentToolDriver, type AgentToolDriver } from "./agentToolDriver";

const listToolThreads = (tool: ProfileTool, ...rest: Parameters<AgentToolDriver["listThreads"]>) =>
  agentToolDriver(tool).listThreads(...rest);
const findToolThread = (tool: ProfileTool, ...rest: Parameters<AgentToolDriver["findThread"]>) =>
  agentToolDriver(tool).findThread(...rest);

const ids = {
  mine: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e01",
  older: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e02",
  dohcRun: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e03",
  otherFolder: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e04",
  wideRoots: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e05",
  subagent: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e06",
};
const lines = (...entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n");

async function written(path: string, text: string, minutesAgo: number) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  const at = new Date(Date.now() - minutesAgo * 60_000);
  await utimes(path, at, at);
}

async function scratch() {
  const base = await createTestScratch("dohc-tool-threads-");
  const root = join(base, "trip");
  const elsewhere = join(base, "trip-2");
  await mkdir(root, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  return { base, root, elsewhere };
}

describe("Claude Code conversations in a workspace's folder", () => {
  async function claudeStore() {
    const { base, root, elsewhere } = await scratch();
    const home = join(base, "claude-home");
    // Claude Code names the folder from the path, so "trip" and "trip-2"
    // can't share one here, but a recorded cwd from another folder can.
    const folder = join(home, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
    const user = (text: string) => ({ type: "user", message: { role: "user", content: text } });
    await written(
      join(folder, `${ids.mine}.jsonl`),
      lines(
        { type: "custom-title", customTitle: "Old name", sessionId: ids.mine },
        { ...user("Plan the budget"), cwd: root, entrypoint: "cli" },
        { type: "custom-title", customTitle: "Trip budget", sessionId: ids.mine },
      ),
      1,
    );
    await written(
      join(folder, `${ids.older}.jsonl`),
      lines(
        { ...user("<command-name>/clear</command-name>"), cwd: root, entrypoint: "cli" },
        user("Book the  hotel\nnear the station"),
      ),
      5,
    );
    await written(
      join(folder, `${ids.dohcRun}.jsonl`),
      lines({ ...user("A dohc chat"), cwd: root, entrypoint: "sdk-cli" }),
      2,
    );
    await written(
      join(folder, `${ids.otherFolder}.jsonl`),
      lines({ ...user("Elsewhere"), cwd: elsewhere, entrypoint: "cli" }),
      3,
    );
    await written(join(folder, "notes.jsonl"), lines(user("not a session")), 0);
    // A first message longer than the part read from the start.
    await written(
      join(folder, `${ids.wideRoots}.jsonl`),
      lines(
        { ...user(`Read this log: ${"x".repeat(80 * 1024)}`), cwd: root, entrypoint: "cli" },
        { type: "assistant", cwd: root, entrypoint: "cli", message: { content: "Read it." } },
        { type: "custom-title", customTitle: "Long log", sessionId: ids.wideRoots },
      ),
      4,
    );
    return { root, stores: { env: { CLAUDE_CONFIG_DIR: home } } };
  }

  it("reads nothing from a relative CLAUDE_CONFIG_DIR", async () => {
    const { root } = await claudeStore();
    await expect(
      listToolThreads(
        "claude",
        root,
        { env: { CLAUDE_CONFIG_DIR: "claude-home" } },
        {
          held: new Set(),
        },
      ),
    ).resolves.toEqual({ threads: [], limit: null });
  });
});

describe("Codex conversations in a workspace's folder", () => {
  async function codexStore() {
    const { base, root, elsewhere } = await scratch();
    const home = join(base, "codex-home");
    const rollout = async (
      day: string,
      id: string,
      meta: Record<string, unknown>,
      minutesAgo: number,
    ) =>
      written(
        join(
          home,
          "sessions",
          ...day.split("/"),
          `rollout-${day.replaceAll("/", "-")}T10-00-00-${id}.jsonl`,
        ),
        lines(
          { type: "session_meta", payload: { id, cwd: root, source: "cli", ...meta } },
          {
            type: "response_item",
          },
        ),
        minutesAgo,
      );
    await rollout("2026/11/30", ids.mine, { runtime_workspace_roots: [root] }, 1);
    await rollout("2026/11/29", ids.older, {}, 5);
    await rollout("2026/11/30", ids.dohcRun, { source: "exec" }, 2);
    await rollout("2026/11/30", ids.otherFolder, { cwd: elsewhere }, 3);
    await rollout("2026/11/30", ids.wideRoots, { runtime_workspace_roots: [root, elsewhere] }, 4);
    await rollout("2026/11/30", ids.subagent, { thread_source: "subagent" }, 4);
    await writeFile(
      join(home, "session_index.jsonl"),
      lines({ id: ids.mine, thread_name: "Trip budget" }, { id: ids.older, thread_name: " " }),
    );
    return { root, home, rollout, stores: { env: { CODEX_HOME: home } } };
  }

  it("finds one by id only in this folder, and one dohc runs only when asked", async () => {
    const { root, stores } = await codexStore();
    await expect(findToolThread("codex", root, ids.older, stores, true)).resolves.toMatchObject({
      id: ids.older,
    });
    await expect(findToolThread("codex", root, ids.dohcRun, stores, true)).resolves.toBeNull();
    await expect(findToolThread("codex", root, ids.dohcRun, stores, false)).resolves.toMatchObject({
      id: ids.dohcRun,
    });
    await expect(findToolThread("codex", root, ids.otherFolder, stores, false)).resolves.toBeNull();
    await expect(findToolThread("codex", root, ids.wideRoots, stores, false)).resolves.toBeNull();
  });
});

describe("OpenCode conversations in a workspace's folder", () => {
  const session = (n: number) => `ses_${String(n).padStart(26, "0")}`;
  async function openCodeStore() {
    const { base, root, elsewhere } = await scratch();
    const data = join(base, "data");
    await mkdir(join(data, "opencode"), { recursive: true });
    const db = new DatabaseSync(join(data, "opencode", "opencode.db"));
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
      title TEXT NOT NULL, permission TEXT, workspace_id TEXT, time_updated INTEGER NOT NULL,
      time_archived INTEGER)`);
    const insert = db.prepare(
      "INSERT INTO session (id, parent_id, directory, title, permission, workspace_id, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // OpenCode stores the folder with forward slashes.
    const at = (path: string) => path.replaceAll("\\", "/");
    const rows: [
      string,
      string | null,
      string,
      string,
      string | null,
      string | null,
      number,
      number | null,
    ][] = [
      [session(1), null, at(root), "Trip budget", null, null, 5_000, null],
      [
        session(2),
        null,
        at(root),
        "New session - 2026-12-01T10:00:00.000Z",
        null,
        null,
        4_000,
        null,
      ],
      // `opencode run` and other hosts keep rules of their own.
      [
        session(3),
        null,
        at(root),
        "A dohc chat",
        '[{"permission":"question","action":"deny"}]',
        null,
        6_000,
        null,
      ],
      [session(4), null, at(elsewhere), "Elsewhere", null, null, 7_000, null],
      [session(5), session(1), at(root), "A subagent", null, null, 8_000, null],
      [session(6), null, at(root), "Put away", null, null, 9_000, 9_500],
      [session(7), null, at(root), "Synced", null, "wrk_1", 10_000, null],
    ];
    for (const row of rows) insert.run(...row);
    db.close();
    return { root, data, stores: { env: { XDG_DATA_HOME: data } } };
  }

  it("reads the database OPENCODE_DB names, and none it would read from the workspace or keeps in memory", async () => {
    const { root, data } = await openCodeStore();
    const named = { env: { XDG_DATA_HOME: data, OPENCODE_DB: "opencode.db" } };
    await expect(findToolThread("opencode", root, session(1), named, true)).resolves.not.toBeNull();
    const absolute = { env: { OPENCODE_DB: join(data, "opencode", "opencode.db") } };
    await expect(
      findToolThread("opencode", root, session(1), absolute, true),
    ).resolves.not.toBeNull();
    for (const env of [
      { XDG_DATA_HOME: "data" },
      { XDG_DATA_HOME: data, OPENCODE_DB: ":memory:" },
      { XDG_DATA_HOME: join(data, "missing") },
    ])
      await expect(
        listToolThreads("opencode", root, { env }, { held: new Set() }),
      ).resolves.toEqual({ threads: [], limit: null });
  });
});
