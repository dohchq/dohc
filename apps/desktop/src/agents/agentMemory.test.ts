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

  it("starts over when an earlier dohc's run may still hold the session", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const before = createAgentMemory(() => path);
    const first = await before.take(turn("message-1"));
    await expect(before.take(turn("message-2"))).resolves.toEqual({
      sessionId: first!.sessionId,
      resume: true,
    });
    const restarted = await createAgentMemory(() => path).take(turn("message-3"));
    expect(restarted).toEqual({ sessionId: expect.any(String), resume: false });
    expect(restarted!.sessionId).not.toBe(first!.sessionId);
  });

  it("starts a new session for a new memory id or a forgotten session", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    const first = await memory.take(turn("message-1"));
    const fresh = await memory.take(turn("message-1", "memory-2"));
    expect(fresh).toEqual({ sessionId: expect.any(String), resume: false });
    expect(fresh!.sessionId).not.toBe(first!.sessionId);

    await memory.forget("trip", "default", first!.sessionId);
    await expect(memory.take(turn("message-2", "memory-2"))).resolves.toEqual({
      sessionId: fresh!.sessionId,
      resume: true,
    });
    await memory.forget("trip", "default", fresh!.sessionId);
    const after = await memory.take(turn("message-2", "memory-2"));
    expect(after).toEqual({ sessionId: expect.any(String), resume: false });
    expect(after!.sessionId).not.toBe(fresh!.sessionId);
  });

  it("takes back a message whose run never started", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    const first = await memory.take(turn("message-1"));
    await memory.release("trip", "default", first!.sessionId, "message-1");
    await expect(createAgentMemory(() => path).take(turn("message-1"))).resolves.toEqual({
      sessionId: first!.sessionId,
      resume: false,
    });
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

  it("continues a picked conversation from the first message, and New thread starts one", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    await memory.choose(pick("default", PICKED));
    await expect(memory.held("trip", "default", "memory-1")).resolves.toEqual({
      sessionId: PICKED,
      started: true,
      running: false,
    });
    await expect(createAgentMemory(() => path).take(turn("message-1"))).resolves.toEqual({
      sessionId: PICKED,
      resume: true,
    });
    const restarted = createAgentMemory(() => path);
    await restarted.choose(pick("default", null));
    await expect(restarted.held("trip", "default", "memory-1")).resolves.toBeNull();
    const fresh = await restarted.take(turn("message-2"));
    expect(fresh).toEqual({ sessionId: expect.any(String), resume: false });
    expect(fresh!.sessionId).not.toBe(PICKED);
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

  it("takes a conversation from an agent whose settings changed for good", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    await memory.choose(pick("default", PICKED));
    const edited = new Map([...SAVED, ["default", "memory-2"]]);
    await memory.choose({ ...pick("nova", PICKED), agents: edited });
    // Putting the old settings back must not hand the conversation to both.
    await expect(memory.held("trip", "default", "memory-1")).resolves.toBeNull();
    await expect(memory.held("trip", "nova", "memory-1")).resolves.toMatchObject({
      sessionId: PICKED,
    });
  });

  it("writes nothing when the workspace closed before the change", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    await expect(
      memory.choose({
        ...pick("default", PICKED),
        beforeWrite: () => {
          throw new Error("closed");
        },
      }),
    ).rejects.toThrow("closed");
    await expect(memory.held("trip", "default", "memory-1")).resolves.toBeNull();
  });
});
