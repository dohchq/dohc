import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { createAgentMemory } from "./agentMemory";

const turn = (triggerMessageId: string, memoryId = "memory-1", workspaceId = "trip") => ({
  workspaceId,
  agentId: "default",
  memoryId,
  triggerMessageId,
});

const PICKED = "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
const SAVED = new Map([
  ["default", "memory-1"],
  ["nova", "memory-1"],
]);
const pick = (agentId: string, sessionId: string | null) => ({
  workspaceId: "trip",
  agentId,
  memoryId: "memory-1",
  sessionId,
  agents: SAVED,
  beforeWrite: () => undefined,
});

describe("agent memory", () => {
  it("keeps two rooms and the agent's private session apart across restarts", async () => {
    const path = join(await createTestScratch("dohc-room-memory-"), "agent-memory.json");
    const before = createAgentMemory(() => path);
    await before.choose(pick("default", PICKED));
    const shop = await before.take({ ...turn("one"), roomId: "shop" });
    await before.finish("trip", "default", shop!.sessionId);
    const fair = await before.take({ ...turn("two"), roomId: "fair" });
    await before.finish("trip", "default", fair!.sessionId);
    expect(new Set([PICKED, shop?.sessionId, fair?.sessionId]).size).toBe(3);
    const after = createAgentMemory(() => path);
    await expect(after.choose(pick("default", shop!.sessionId))).rejects.toThrow("room");
    await expect(after.take(turn("three"))).resolves.toEqual({ sessionId: PICKED, resume: true });
    await expect(after.take({ ...turn("four"), roomId: "shop" })).resolves.toEqual({
      ...shop,
      resume: true,
    });
    await expect(after.take({ ...turn("five"), roomId: "fair" })).resolves.toEqual({
      ...fair,
      resume: true,
    });
  });

  it("gives each message to a session once, even after dohc restarts", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const before = createAgentMemory(() => path);
    const first = await before.take(turn("message-1"));
    expect(first).toEqual({ sessionId: expect.any(String), resume: false });
    await before.finish("trip", "default", first!.sessionId);

    const restarted = createAgentMemory(() => path);
    await expect(restarted.take(turn("message-1"))).resolves.toBeNull();
    await expect(restarted.take(turn("message-2"))).resolves.toEqual({
      sessionId: first!.sessionId,
      resume: true,
    });
    const other = await restarted.take(turn("message-1", "memory-1", "fundraiser"));
    expect(other?.sessionId).not.toBe(first!.sessionId);
  });

  it("sets a damaged file aside and starts fresh", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    await writeFile(path, "{not json");
    await expect(createAgentMemory(() => path).take(turn("message-1"))).resolves.toEqual({
      sessionId: expect.any(String),
      resume: false,
    });
    await expect(readFile(`${path}.damaged`, "utf8")).resolves.toBe("{not json");
  });

  it("refuses a conversation another saved agent continues, and a change while its own run works", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    const running = await memory.take(turn("message-1"));
    await expect(memory.choose(pick("nova", running!.sessionId))).rejects.toThrow(
      "Another agent already continues this conversation.",
    );
    await expect(memory.choose(pick("default", null))).rejects.toThrow(
      "This agent is working in this workspace. Try again when it finishes.",
    );
    await expect(memory.holders("trip", SAVED)).resolves.toEqual(
      new Map([[running!.sessionId, "default"]]),
    );
    // A removed agent, one that keeps its thread under another id now, and
    // another workspace's record hold nothing.
    const onlyNova = new Map([["nova", "memory-1"]]);
    await expect(memory.holders("trip", onlyNova)).resolves.toEqual(new Map());
    await expect(memory.holders("trip", new Map([["default", "memory-2"]]))).resolves.toEqual(
      new Map(),
    );
    await expect(memory.holders("fundraiser", SAVED)).resolves.toEqual(new Map());
    await memory.choose({ ...pick("nova", running!.sessionId), agents: onlyNova });
    await memory.finish("trip", "default", running!.sessionId);
    await memory.choose(pick("default", null));
    await expect(memory.holders("trip", SAVED)).resolves.toEqual(
      new Map([[running!.sessionId, "nova"]]),
    );
  });
});
