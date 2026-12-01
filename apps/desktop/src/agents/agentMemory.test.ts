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

describe("agent memory", () => {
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
    const picked = "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
    await memory.choose({
      workspaceId: "trip",
      agentId: "default",
      memoryId: "memory-1",
      sessionId: picked,
    });
    await expect(memory.held("trip", "default", "memory-1")).resolves.toEqual({
      sessionId: picked,
      started: true,
      running: false,
    });
    await expect(createAgentMemory(() => path).take(turn("message-1"))).resolves.toEqual({
      sessionId: picked,
      resume: true,
    });
    const restarted = createAgentMemory(() => path);
    await restarted.choose({
      workspaceId: "trip",
      agentId: "default",
      memoryId: "memory-1",
      sessionId: null,
    });
    await expect(restarted.held("trip", "default", "memory-1")).resolves.toBeNull();
    const fresh = await restarted.take(turn("message-2"));
    expect(fresh).toEqual({ sessionId: expect.any(String), resume: false });
    expect(fresh!.sessionId).not.toBe(picked);
  });

  it("refuses a conversation another agent continues, and a change while its own run works", async () => {
    const path = join(await createTestScratch("dohc-agent-memory-"), "agent-memory.json");
    const memory = createAgentMemory(() => path);
    const running = await memory.take(turn("message-1"));
    await expect(
      memory.choose({
        workspaceId: "trip",
        agentId: "nova",
        memoryId: "memory-1",
        sessionId: running!.sessionId,
      }),
    ).rejects.toThrow("Another agent already continues this conversation.");
    await expect(
      memory.choose({
        workspaceId: "trip",
        agentId: "default",
        memoryId: "memory-1",
        sessionId: null,
      }),
    ).rejects.toThrow("This agent is working in this workspace. Try again when it finishes.");
    await expect(memory.holders()).resolves.toEqual(new Map([[running!.sessionId, "default"]]));
    await memory.finish("trip", "default", running!.sessionId);
    await memory.choose({
      workspaceId: "trip",
      agentId: "default",
      memoryId: "memory-1",
      sessionId: null,
    });
    await expect(memory.holders()).resolves.toEqual(new Map());
  });
});
