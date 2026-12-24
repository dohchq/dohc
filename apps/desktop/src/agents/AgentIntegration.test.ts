import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ActiveAgentRun } from "./activeAgentRun";
import { agentRunsFileName } from "./AgentIntegration";
import { createInMemoryAgentIntegration as createAgentIntegration } from "./AgentIntegration.testSupport";
import { createTestScratch } from "../workspaces/testTemp";

const historyRead = vi.hoisted(() => ({ failure: null as Error | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      if (historyRead.failure && String(args[0]).endsWith(agentRunsFileName("install-local"))) {
        return Promise.reject(historyRead.failure);
      }
      return actual.readFile(...args);
    },
  };
});

// Holds the first attribution clear (end A's) until the test releases it.
// "queued" settles capture calls in order like workspaceEngineCapture's
// enqueueResult; "independent" lets later calls settle around the held one.

const runsFolder = (root: string) => join(root, ".dohc", "agent-runs");
const runsPath = (root: string) => join(runsFolder(root), agentRunsFileName("install-local"));

async function withWorkspace<T>(
  fn: (input: {
    root: string;
    setSlot: (r: ActiveAgentRun | null) => void;
    slots: Array<ActiveAgentRun | null>;
  }) => Promise<T>,
): Promise<T> {
  const root = await createTestScratch("dohc-agent-test-");
  const slots: Array<ActiveAgentRun | null> = [];
  try {
    return await fn({ root, setSlot: (r) => slots.push(r), slots });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("AgentIntegration", () => {
  it("ending a non-active run never clears a newer active run's slot", async () => {
    await withWorkspace(async ({ root, setSlot, slots }) => {
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });
      const a = await integration.startAgentRun("ws", "terminal");
      const b = await integration.startAgentRun("ws", "terminal");
      // End the older run A: B still owns the workspace, so its attribution
      // slot must stay set (not silently cleared to local).
      await integration.endAgentRun("ws", a.id);
      expect(slots.at(-1)).toEqual({
        agentId: "terminal",
        onBehalfOf: "person-local",
        agentRunId: b.id,
        depth: 0,
      });
      expect(await integration.getAgentRunStatus("ws")).toMatchObject({
        activeRun: { id: b.id },
      });
    });
  });

  it("marks a run its process left running as interrupted when the next process starts", async () => {
    await withWorkspace(async ({ root, setSlot }) => {
      const before = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });
      const run = await before.startAgentRun("ws", "terminal");
      const after = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, next) => setSlot(next),
        now: () => 99,
      });
      await expect(after.getAgentRunStatus("ws")).resolves.toEqual({
        activeRun: null,
        lastRun: expect.objectContaining({ id: run.id, status: "interrupted", endedAt: 99 }),
      });
      const persisted = JSON.parse(await readFile(runsPath(root), "utf8"));
      expect(persisted).toMatchObject([{ id: run.id, status: "interrupted", endedAt: 99 }]);
    });
  });

  it.each([
    ["empty", ""],
    ["zeroed", "\0".repeat(64)],
    ["cut off", '[{ "id": "run-1", "star'],
    ["not run records", '{ "runs": [] }'],
  ])("starts a run when the history is %s, and keeps that file aside", async (_name, damaged) => {
    await withWorkspace(async ({ root, setSlot }) => {
      await mkdir(runsFolder(root), { recursive: true });
      await writeFile(runsPath(root), damaged);
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });

      const run = await integration.startAgentRun("ws", "terminal");

      const aside = `${agentRunsFileName("install-local")}.damaged`;
      expect(run.damagedHistory).toBe(`.dohc/agent-runs/${aside}`);
      expect(await readFile(join(runsFolder(root), aside), "utf8")).toBe(damaged);
      expect(JSON.parse(await readFile(runsPath(root), "utf8"))).toEqual([
        expect.objectContaining({ id: run.id, status: "running" }),
      ]);
      // Only the run that set the file aside reports it.
      const next = await integration.startAgentRun("ws", "terminal");
      expect(next.damagedHistory).toBeUndefined();
    });
  });

  it("still says where a damaged history went when the run that moved it failed", async () => {
    await withWorkspace(async ({ root }) => {
      await mkdir(runsFolder(root), { recursive: true });
      await writeFile(runsPath(root), "");
      let failure: Error | null = new Error("slot closed");
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: () => {
          if (failure) throw failure;
        },
      });
      await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow("slot closed");
      failure = null;

      const run = await integration.startAgentRun("ws", "terminal");

      expect(run.damagedHistory).toBe(
        `.dohc/agent-runs/${agentRunsFileName("install-local")}.damaged`,
      );
    });
  });

  it("stops a run whose history was damaged while it ran", async () => {
    await withWorkspace(async ({ root, setSlot }) => {
      const ended: string[] = [];
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
        onRunEnded: ({ runId }) => ended.push(runId),
      });
      const run = await integration.startAgentRun("ws", "terminal");
      await writeFile(runsPath(root), "\0".repeat(64));

      await integration.endAgentRun("ws", run.id);

      expect((await integration.getAgentRunStatus("ws")).activeRun).toBeNull();
      // Requests that waited for the run can start now.
      expect(ended).toEqual([run.id]);
      const next = await integration.startAgentRun("ws", "terminal");
      expect(next.damagedHistory).toBeDefined();
    });
  });

  it("refuses to start a run while the history cannot be read, and leaves it in place", async () => {
    await withWorkspace(async ({ root, setSlot }) => {
      await mkdir(runsFolder(root), { recursive: true });
      await writeFile(runsPath(root), "[]");
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });
      historyRead.failure = Object.assign(new Error("busy"), { code: "EBUSY" });
      try {
        await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow(
          "dohc could not read this workspace's agent run history.",
        );
      } finally {
        historyRead.failure = null;
      }
      expect(await readdir(runsFolder(root))).toEqual([agentRunsFileName("install-local")]);
    });
  });

  it.each([
    [
      ".dohc",
      "dohc could not open this workspace's .dohc folder. A link is at .dohc, which must be a real folder. Remove or rename that link. Then retry.",
    ],
    [
      ".dohc/agent-runs",
      "dohc could not open this workspace's agent run history. A link is at .dohc/agent-runs, which must be a real folder. Remove or rename that link. Then retry.",
    ],
  ])(
    "refuses to write agent runs through a symlinked %s and never lands files outside",
    async (link, refusal) => {
      await withWorkspace(async ({ root, setSlot }) => {
        const outside = await createTestScratch("dohc-agent-escape-");
        try {
          if (link !== ".dohc") await mkdir(join(root, ".dohc"));
          await symlink(outside, join(root, link), "dir");
          const integration = createAgentIntegration({
            rootFor: () => root,
            setAgentRun: (_id, run) => setSlot(run),
          });
          await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow(refusal);
          expect(await readdir(outside)).toEqual([]);
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });
    },
  );

  // Two computers share one workspace folder through a file-sync service
  // such as iCloud Drive. Each computer has its own copy. A sync copies each
  // file one computer changed since the last sync to the other; when both
  // changed the same file, it keeps the winner's version whole.
  describe("with two computers syncing one workspace", () => {
    async function filesUnder(root: string): Promise<Map<string, string>> {
      const files = new Map<string, string>();
      const folder = join(root, ".dohc");
      for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        files.set(relative(folder, path), await readFile(path, "utf8"));
      }
      return files;
    }

    function fileSync(rootA: string, rootB: string) {
      let synced = new Map<string, string>();
      return async (winner: "a" | "b") => {
        const [a, b] = await Promise.all([filesUnder(rootA), filesUnder(rootB)]);
        for (const path of new Set([...a.keys(), ...b.keys()])) {
          const aChanged = a.get(path) !== synced.get(path);
          const bChanged = b.get(path) !== synced.get(path);
          const keepA = aChanged && (!bChanged || winner === "a");
          const [source, target] = keepA ? [a, rootB] : [b, rootA];
          const kept = source.get(path);
          if (kept === undefined || a.get(path) === b.get(path)) continue;
          await mkdir(dirname(join(target, ".dohc", path)), { recursive: true });
          await writeFile(join(target, ".dohc", path), kept);
        }
        synced = await filesUnder(rootA);
      };
    }

    async function recordsUnder(root: string): Promise<Array<{ id: string; status: string }>> {
      const found: Array<{ id: string; status: string }> = [];
      for (const source of (await filesUnder(root)).values()) {
        found.push(...(JSON.parse(source) as Array<{ id: string; status: string }>));
      }
      return found.sort((left, right) => left.id.localeCompare(right.id));
    }

    it("keeps every run record and run-end hook when both start and end runs before a sync", async () => {
      await withWorkspace(async ({ root: rootA }) => {
        await withWorkspace(async ({ root: rootB }) => {
          const ended: string[] = [];
          const computer = (root: string, installId: string, ids: string[]) =>
            createAgentIntegration({
              rootFor: () => root,
              installId: () => installId,
              createId: () => ids.shift() ?? "run-extra",
              setAgentRun: () => undefined,
              onRunEnded: ({ runId }) => ended.push(runId),
            });
          const a = computer(rootA, "local:computer-a", ["a-1", "a-2"]);
          const b = computer(rootB, "local:computer-b", ["b-1", "b-2"]);

          const sync = fileSync(rootA, rootB);

          await a.startAgentRun("ws", "terminal");
          await b.startAgentRun("ws", "terminal");
          await sync("a");
          await b.endAgentRun("ws", "b-1");
          await a.endAgentRun("ws", "a-1");
          await a.startAgentRun("ws", "terminal");
          await b.startAgentRun("ws", "terminal");
          await sync("b");
          await a.endAgentRun("ws", "a-2", "failed");
          await b.endAgentRun("ws", "b-2");
          await sync("a");

          expect(ended.sort()).toEqual(["a-1", "a-2", "b-1", "b-2"]);
          const expected = [
            { id: "a-1", status: "complete" },
            { id: "a-2", status: "failed" },
            { id: "b-1", status: "complete" },
            { id: "b-2", status: "complete" },
          ];
          expect(await recordsUnder(rootA)).toMatchObject(expected);
          expect(await recordsUnder(rootB)).toMatchObject(expected);
        });
      });
    });
  });
});
