import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { findToolThread, listToolThreads } from "./agentToolThreads";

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

  it("lists the ones a person started in Claude Code here, newest first, with their titles", async () => {
    const { root, stores } = await claudeStore();
    const { threads } = await listToolThreads("claude", root, stores, { held: new Set() });
    expect(threads.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: ids.mine, title: "Trip budget" },
      { id: ids.wideRoots, title: "Long log" },
      { id: ids.older, title: "Book the hotel near the station" },
    ]);
    await expect(
      listToolThreads("claude", root, stores, {
        held: new Set([ids.mine]),
        titleContains: "HOTEL",
      }),
    ).resolves.toEqual({ threads: [expect.objectContaining({ id: ids.older })], limit: null });
  });

  it("finds a conversation dohc continues even though it didn't start there", async () => {
    const { root, stores } = await claudeStore();
    await expect(findToolThread("claude", root, ids.dohcRun, stores, true)).resolves.toBeNull();
    await expect(findToolThread("claude", root, ids.dohcRun, stores, false)).resolves.toMatchObject(
      { id: ids.dohcRun, title: "A dohc chat" },
    );
    await expect(
      findToolThread("claude", root, ids.otherFolder, stores, false),
    ).resolves.toBeNull();
    await expect(findToolThread("claude", root, "../notes", stores, false)).resolves.toBeNull();
  });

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

  it("lists the ones a person started in Codex here that keep to this folder", async () => {
    const { root, stores } = await codexStore();
    const { threads, limit } = await listToolThreads("codex", root, stores, { held: new Set() });
    expect(threads.map(({ id }) => id)).toEqual([ids.mine, ids.older]);
    expect(threads[0]!.title).toBe("Trip budget");
    expect(limit).toBeNull();
    await expect(
      listToolThreads("codex", root, stores, { held: new Set(), titleContains: "budget" }),
    ).resolves.toEqual({ threads: [expect.objectContaining({ id: ids.mine })], limit: null });
  });

  it("says when newer conversations elsewhere fill the list's limit, and a search still finds this folder's", async () => {
    const { root, rollout, stores } = await codexStore();
    for (let index = 0; index < 400; index += 1)
      await rollout(
        "2026/12/01",
        `7a000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        { source: "exec" },
        0,
      );
    await expect(listToolThreads("codex", root, stores, { held: new Set() })).resolves.toEqual({
      threads: [],
      limit: 400,
    });
    await expect(
      listToolThreads("codex", root, stores, { held: new Set(), titleContains: "budget" }),
    ).resolves.toEqual({ threads: [expect.objectContaining({ id: ids.mine })], limit: null });
  });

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
