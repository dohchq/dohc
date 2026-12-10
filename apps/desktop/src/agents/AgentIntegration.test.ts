import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ActiveAgentRun } from "./activeAgentRun";
import {
  agentRunsFileName,
  AgentIntegrationState,
  createAgentIntegration as createPhysicalAgentIntegration,
} from "./AgentIntegration";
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
  it("persists a run record, sets then clears the watcher slot", async () => {
    await withWorkspace(async ({ root, setSlot, slots }) => {
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });

      const run = await integration.startAgentRun("ws", "terminal");
      expect(run).toMatchObject({
        status: "running",
        agentId: "terminal",
        onBehalfOf: "person-local",
      });
      expect(slots.at(-1)).toEqual({
        agentId: "terminal",
        onBehalfOf: "person-local",
        agentRunId: run.id,
        depth: 0,
      });

      const persisted = JSON.parse(await readFile(runsPath(root), "utf8"));
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toMatchObject({ id: run.id, status: "running" });

      await integration.endAgentRun("ws", run.id);
      expect(slots.at(-1)).toBeNull();
      const after = JSON.parse(await readFile(runsPath(root), "utf8"));
      expect(after[0]).toMatchObject({ status: "complete" });
      expect(after[0].endedAt).toBeTypeOf("number");
    });
  });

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

  it.each([
    ["invalid JSON", "[{"],
    ["null", "null"],
    ["object", "{}"],
    ["invalid record", '[{"id":"bad-start","startedAt":"yesterday","status":"complete"}]'],
    [
      "mixed valid and invalid records",
      JSON.stringify([
        {
          id: "run-valid",
          startedAt: 1,
          endedAt: 2,
          agentId: "dohc-mcp",
          onBehalfOf: "person-local",
          status: "failed",
          incarnation: "process-1",
        },
        {
          id: "bad-status",
          startedAt: 3,
          agentId: "dohc-mcp",
          onBehalfOf: "person-local",
          status: "done",
          incarnation: "process-1",
        },
      ]),
    ],
  ])(
    "preserves history and keeps an active run stoppable when history contains %s",
    async (_label, source) => {
      await withWorkspace(async ({ root, setSlot }) => {
        const setAgentRun = vi.fn((_id: string, run: ActiveAgentRun | null) => setSlot(run));
        const onRunEnded = vi.fn();
        const integration = createAgentIntegration({
          rootFor: () => root,
          setAgentRun,
          onRunEnded,
        });
        const run = await integration.startAgentRun("ws", "terminal");
        const path = runsPath(root);
        await writeFile(path, source);
        const bytes = await readFile(path);
        setAgentRun.mockClear();
        await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow(
          /agent run history/,
        );
        await expect(integration.getAgentRunStatus("ws")).resolves.toMatchObject({
          activeRun: { id: run.id, status: "running" },
        });
        expect(setAgentRun).not.toHaveBeenCalled();
        await expect(integration.endAgentRun("ws", run.id)).rejects.toThrow(/agent run history/);
        await expect(integration.getAgentRunStatus("ws")).resolves.toEqual({
          activeRun: null,
          lastRun: null,
        });
        expect(await readFile(path)).toEqual(bytes);
        expect(await readdir(runsFolder(root))).toEqual([agentRunsFileName("install-local")]);
        expect(setAgentRun).toHaveBeenCalledExactlyOnceWith("ws", null);
        expect(onRunEnded).not.toHaveBeenCalled();
        await writeFile(path, JSON.stringify([run]));
        await expect(integration.getAgentRunStatus("ws")).resolves.toMatchObject({
          activeRun: null,
        });
        setAgentRun.mockClear();
        await integration.endAgentRun("ws", run.id);
        expect(setAgentRun).not.toHaveBeenCalled();
        expect(onRunEnded).toHaveBeenCalledOnce();
      });
    },
  );

  it("does not start a run when an inactive workspace's history is unreadable", async () => {
    await withWorkspace(async ({ root, setSlot, slots }) => {
      await mkdir(runsFolder(root), { recursive: true });
      const path = runsPath(root);
      await writeFile(path, "not JSON\n");
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_id, run) => setSlot(run),
      });
      await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow(/invalid JSON/);
      await expect(integration.getAgentRunStatus("ws")).resolves.toEqual({
        activeRun: null,
        lastRun: null,
      });
      expect(slots).toEqual([]);
      expect(await readFile(path, "utf8")).toBe("not JSON\n");
    });
  });

  // endAgentRun is the single funnel every terminal run path goes
  // through (driver turn-completed, panel Stop, the endAgentRun IPC), so the
  // post-run dispatch scan listens here, not on each caller.

  it("records a failed start when the workspace attribution slot is occupied", async () => {
    await withWorkspace(async ({ root }) => {
      const integration = createAgentIntegration({
        rootFor: () => root,
        setAgentRun: (_workspaceId, run) => {
          if (run) throw new Error("slot occupied");
        },
      });
      await expect(integration.startAgentRun("ws", "terminal")).rejects.toThrow("slot occupied");
      await expect(integration.getAgentRunStatus("ws")).resolves.toMatchObject({
        activeRun: null,
        lastRun: { status: "failed" },
      });
    });
  });

  it("does not install an old run after the attachment changes mid-start", async () => {
    await withWorkspace(async ({ root }) => {
      const oldState = new AgentIntegrationState();
      const successorState = new AgentIntegrationState();
      let currentState = oldState;
      const setStarted = Promise.withResolvers<void>();
      const allowSettle = Promise.withResolvers<void>();
      const integration = createPhysicalAgentIntegration({
        localPersonId: () => "person-local",
        installId: () => "install-local",
        workspaceIds: () => ["ws"],
        acquire: () => {
          const heldState = currentState;
          return {
            attachmentId: Symbol.for("test-old-attachment"),
            workspaceId: "ws",
            rootPath: root,
            state: heldState,
            assertCurrent: () => {
              if (currentState !== heldState) {
                throw new Error("This workspace was closed. Open it again.");
              }
            },
            setAgentRun: async () => {
              setStarted.resolve();
              await allowSettle.promise;
            },
            release: () => undefined,
          };
        },
      });

      const starting = integration.startAgentRun("ws", "terminal");
      await setStarted.promise;
      currentState = successorState;
      allowSettle.resolve();

      await expect(starting).rejects.toThrow("This workspace was closed. Open it again.");
      expect(oldState.activeRun).toBeNull();
      expect(successorState.activeRun).toBeNull();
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
