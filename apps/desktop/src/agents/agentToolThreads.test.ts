import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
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
  older: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e02",
  dohcRun: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e03",
  otherFolder: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e04",
  wideRoots: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e05",
};
const lines = (...entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n");

async function written(path: string, text: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

async function scratch() {
  const base = await createTestScratch("dohc-tool-threads-");
  const root = join(base, "trip");
  const elsewhere = join(base, "trip-2");
  await mkdir(root, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  return { base, root, elsewhere };
}

describe("Codex conversations in a workspace's folder", () => {
  async function codexStore() {
    const { base, root, elsewhere } = await scratch();
    const home = join(base, "codex-home");
    const rollout = async (day: string, id: string, meta: Record<string, unknown>) =>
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
      );
    await rollout("2026/11/29", ids.older, {});
    await rollout("2026/11/30", ids.dohcRun, { source: "exec" });
    await rollout("2026/11/30", ids.otherFolder, { cwd: elsewhere });
    await rollout("2026/11/30", ids.wideRoots, { runtime_workspace_roots: [root, elsewhere] });
    return { root, stores: { env: { CODEX_HOME: home } } };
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
    const { base, root } = await scratch();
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
    insert.run(session(1), null, at(root), "Trip budget", null, null, 5_000, null);
    db.close();
    return { root, data };
  }

  it("reads the database OPENCODE_DB names, and none it would read from the workspace or keeps in memory", async () => {
    const { root, data } = await openCodeStore();
    const named = { env: { XDG_DATA_HOME: data, OPENCODE_DB: "opencode.db" } };
    await expect(findToolThread("opencode", root, session(1), named, true)).resolves.not.toBeNull();
    const absolute = { env: { OPENCODE_DB: join(data, "opencode", "opencode.db") } };
    await expect(
      findToolThread("opencode", root, session(1), absolute, true),
    ).resolves.not.toBeNull();
    const relativeData = relative(process.cwd(), data);
    for (const env of [
      { XDG_DATA_HOME: isAbsolute(relativeData) ? "data" : relativeData },
      { XDG_DATA_HOME: data, OPENCODE_DB: ":memory:" },
      { XDG_DATA_HOME: join(data, "missing") },
    ])
      await expect(
        listToolThreads("opencode", root, { env }, { held: new Set() }),
      ).resolves.toEqual({ threads: [], limit: null });
  });
});
