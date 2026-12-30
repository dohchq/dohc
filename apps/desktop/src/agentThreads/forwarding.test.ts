import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createForwarding,
  forwardIdOf,
  type AgentThreadTool,
  type ForwardingDependencies,
  type ServedAgent,
} from "./forwarding";
import { deferred } from "../testing/deferred";
import type { Room } from "../workspaces/room";

const WORKSPACE = "ws-1";

type Chats = ForwardingDependencies["chats"];
type Request = Awaited<ReturnType<Chats["listAgentRequestsPage"]>>["requests"][number];
type Sent = Parameters<AgentThreadTool["forward"]>[0];

const agent: ServedAgent = {
  id: "chief",
  threadId: "t3-thread-1",
  whileBusy: "line",
  note: null,
  reader: {
    kind: "connected",
    agentId: "chief",
    handle: "chief",
    requesters: [],
    unattributedCounts: true,
  },
};

const request = (messageId: string, createdAtMs: number, over: Partial<Request> = {}): Request => ({
  threadId: "thread-a",
  messageId,
  channel: { id: "channel-1", kind: "agent", name: "Chief", slug: "chief", purpose: "" },
  author: { kind: "human", displayName: "Ice" },
  body: `body of ${messageId}`,
  createdAtMs,
  ...over,
});

const after = (
  row: { createdAtMs: number; messageId: string },
  place: { createdAtMs: number; messageId: string } | undefined,
) =>
  !place ||
  row.createdAtMs > place.createdAtMs ||
  (row.createdAtMs === place.createdAtMs && row.messageId > place.messageId);

/**
 * Chats that keep each agent's read place in a thread the way the engine does: it only moves forward, and a message
 * in `late` stays unread behind it until a mark names it.
 */
function fakeChats(requests: Request[]) {
  const read = new Map<string, { createdAtMs: number; messageId: string }>();
  const place = (reader: ServedAgent["reader"], threadId: string) =>
    `${reader.agentId}
${threadId}`;
  const marks: string[] = [];
  const late = new Set<string>();
  const chats = {
    listAgentRequestsPage: async (input: Parameters<Chats["listAgentRequestsPage"]>[0]) => {
      const rows = requests
        .filter(
          (row) =>
            (after(row, read.get(place(input.reader as ServedAgent["reader"], row.threadId))) ||
              (late.has(row.messageId) && !marks.includes(row.messageId))) &&
            after(row, input.after),
        )
        .sort((a, b) => a.createdAtMs - b.createdAtMs || a.messageId.localeCompare(b.messageId));
      const limit = input.limit ?? 50;
      return { requests: rows.slice(0, limit), more: rows.length > limit };
    },
    markThreadReadByAgent: async (input: Parameters<Chats["markThreadReadByAgent"]>[0]) => {
      const key = place(input.reader as ServedAgent["reader"], input.threadId);
      if (after(input.upTo, read.get(key))) read.set(key, input.upTo);
      marks.push(input.upTo.messageId);
    },
    getThread: async () => ({
      messageCount: 7,
      thread: { id: "thread-a", title: "title of thread-a" },
      channel: { kind: "agent", agentId: "chief" },
    }),
  };
  return {
    chats: chats as unknown as Chats,
    marks,
    late,
  };
}

function setup(requests: Request[], over: Partial<ForwardingDependencies> = {}) {
  const store = fakeChats(requests);
  const sent: Sent[] = [];
  const problems: Array<[string, string | null, unknown]> = [];
  const tool = {
    forward: vi.fn(async (input: Sent): Promise<{ runId: string | null } | "held" | void> => {
      sent.push(input);
    }),
  };
  const forwarding = createForwarding({
    cli: { program: "dohc", notes: [] },
    workspace: async () => ({ name: "Launch", agents: [agent] }),
    chats: store.chats,
    tool,
    onProblem: (...problem) => void problems.push(problem),
    retryAfterMs: [1_000, 5_000],
    ...over,
  });
  return { ...store, sent, problems, tool, forwarding };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("forwarding", () => {
  it("includes a scoped lookup command only for work links outside code", async () => {
    const ref = "-" + "a".repeat(42);
    const link = `@[work:${ref}]`;
    const { forwarding, sent } = setup([
      request("m1", 10, { body: `Update ${link}` }),
      request("m2", 20, { body: `Explain \`${link}\`` }),
    ]);

    await forwarding.wake(WORKSPACE);

    expect(sent[0]!.message).toContain(
      `links work --workspace ws-1 --agent-id chief --json -- ${ref}`,
    );
    expect(sent[0]!.message.match(/\bopen:\s*null\b/gi)).toHaveLength(1);
    expect(sent[1]!.message).not.toContain("links work");
  });

  it("distinguishes identical poll answers by their chat handles in the original thread", async () => {
    const body = "B\n\nKeep the typography from A.";
    const { forwarding, sent, marks } = setup([
      request("message-first", 10, { body }),
      request("message-second", 20, { body }),
    ]);

    await forwarding.wake(WORKSPACE);
    await forwarding.wake(WORKSPACE);

    expect(marks).toEqual(["message-first", "message-second"]);
    expect(sent).toHaveLength(2);
    for (const [index, id] of ["first", "second"].entries()) {
      const { threadId, message } = sent[index]!;
      expect(threadId).toBe(agent.threadId);
      expect(message).toContain(`\n\n${body}\n\n`);
      expect(message).toContain(`answer in msg_${id}`);
      expect(message).toContain(`Find this message by "msg_${id}"`);
      expect(message).toContain("replying to");
      expect(message).toContain("thread root");
      expect(message).toContain("chat show th_a --workspace ws-1 --agent-id chief --peek");
      // Only the original question may have a link to the page being changed.
      expect(message).toMatch(/\bopen:\s*null\b/i);
      expect(message).not.toContain("links work");
    }
  });

  it("gives each unread message to the agent's thread once, oldest first", async () => {
    const { forwarding, sent, marks } = setup([request("m2", 20), request("m1", 10)]);

    await forwarding.wake(WORKSPACE);
    await forwarding.wake(WORKSPACE);

    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m2", "t3-thread-1"),
    ]);
    expect(sent.every((message) => message.threadId === "t3-thread-1")).toBe(true);
    expect(sent[0]!.how).toBe("line");
    expect(marks).toEqual(["m1", "m2"]);
  });

  it("gives a message that arrived behind the agent's read place to its thread, once", async () => {
    const requests = [request("m2", 20)];
    const { forwarding, sent, marks, late } = setup(requests);
    await forwarding.wake(WORKSPACE);

    requests.push(request("m1", 10));
    late.add("m1");
    await forwarding.wake(WORKSPACE);
    await forwarding.wake(WORKSPACE);

    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m2", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
    ]);
    expect(marks).toEqual(["m2", "m1"]);
  });

  it("sets aside every message it meets, so a late one is not forwarded afterwards", async () => {
    const { forwarding, sent, late } = setup([
      request("m1", 10),
      request("m2", 20),
      request("m3", 30),
    ]);
    late.add("m1");
    late.add("m2");

    await forwarding.setAside(WORKSPACE, agent);
    await forwarding.wake(WORKSPACE);

    expect(sent).toEqual([]);
  });

  it("leaves a message unread when the tool did not take it, and tries again under the same id", async () => {
    vi.useFakeTimers();
    const { forwarding, sent, tool, problems, marks } = setup([request("m1", 10)]);
    const down = new Error("T3 Code is not running");
    tool.forward.mockRejectedValueOnce(down);

    await forwarding.wake(WORKSPACE);

    expect(sent).toEqual([]);
    expect(marks).toEqual([]);
    expect(problems).toEqual([[WORKSPACE, "chief", down]]);

    await vi.advanceTimersByTimeAsync(1_000);
    await forwarding.wake(WORKSPACE);

    expect(tool.forward).toHaveBeenCalledTimes(2);
    expect(tool.forward.mock.calls[0]![0].forwardId).toBe(tool.forward.mock.calls[1]![0].forwardId);
    expect(marks).toEqual(["m1"]);
    expect(problems.at(-1)).toEqual([WORKSPACE, "chief", null]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps each workspace's messages in that workspace", async () => {
    // Two workspaces hold a message with the same id, in a chat thread with
    // the same id, for an agent with the same id.
    const stores = {
      "ws-1": fakeChats([request("m1", 10, { body: "from one" })]),
      "ws-2": fakeChats([request("m1", 10, { body: "from two" })]),
    };
    const asked: string[] = [];
    const store = (workspaceId: string) => {
      asked.push(workspaceId);
      return stores[workspaceId as keyof typeof stores].chats;
    };
    const sent: Sent[] = [];
    const forwarding = createForwarding({
      cli: { program: "dohc", notes: [] },
      workspace: async (workspaceId) => ({ name: workspaceId, agents: [agent] }),
      chats: {
        listAgentRequestsPage: (input) => store(input.workspaceId).listAgentRequestsPage(input),
        markThreadReadByAgent: (input) => store(input.workspaceId).markThreadReadByAgent(input),
        getThread: (input) => store(input.workspaceId).getThread(input),
      },
      tool: { forward: async (input) => void sent.push(input) },
      onProblem: () => {},
    });

    await forwarding.wake("ws-1");

    expect(new Set(asked)).toEqual(new Set(["ws-1"]));
    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf("ws-1", "chief", "m1", "t3-thread-1"),
    ]);
    expect(sent[0]!.message).toContain("from one");
    expect(sent[0]!.message).toContain("--workspace ws-1 ");
    expect(stores["ws-1"].marks).toEqual(["m1"]);
    expect(stores["ws-2"].marks).toEqual([]);

    await forwarding.wake("ws-2");

    expect(sent[1]!.forwardId).toBe(forwardIdOf("ws-2", "chief", "m1", "t3-thread-1"));
    expect(sent[1]!.forwardId).not.toBe(sent[0]!.forwardId);
    expect(sent[1]!.message).toContain("from two");
    expect(sent[1]!.message).toContain("--workspace ws-2 ");
    expect(stores["ws-2"].marks).toEqual(["m1"]);
  });

  // A home's Rooms as a pass meets them: while `checked` is false, a Room
  // can't be checked, and each read of it asks for a check.
  const doubtedRooms = (checked: () => boolean) => {
    const room = { folderPath: "canvas-1" } as unknown as Room;
    let asks = 0;
    return () => ({
      roomOf: async () => room,
      open: () => {
        if (checked()) return true;
        asks += 1;
        return false;
      },
      standing: () => (checked() ? ("open" as const) : ("unchecked" as const)),
      asked: () => asks,
    });
  };

  it("keeps a thread's later requests behind one held at its first check", async () => {
    // The listing ends just after the thread's first request is read.
    let checked = false;
    const rooms = doubtedRooms(() => {
      if (!checked) queueMicrotask(() => (checked = true));
      return checked;
    });
    const { forwarding, sent, marks } = setup([request("m1", 10), request("m2", 20)], { rooms });

    await forwarding.wake(WORKSPACE);
    expect(sent).toEqual([]);
    expect(marks).toEqual([]);

    await forwarding.wake(WORKSPACE);
    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m2", "t3-thread-1"),
    ]);
  });

  it("keeps a thread's later requests behind one held as the tool got ready", async () => {
    let doubt = false;
    const room = { folderPath: "canvas-1" } as unknown as Room;
    const rooms = () => ({
      roomOf: async () => room,
      open: () => !doubt,
      standing: () => (doubt ? ("unchecked" as const) : ("open" as const)),
      asked: () => 0,
    });
    const { forwarding, sent, tool, marks } = setup([request("m1", 10), request("m2", 20)], {
      rooms,
    });
    // A pull starts as the first request goes, and ends at once.
    tool.forward.mockImplementationOnce(async (input) => {
      doubt = true;
      const goes = input.stillGoes?.() ?? true;
      doubt = false;
      if (!goes) return "held";
      sent.push(input);
    });

    await forwarding.wake(WORKSPACE);
    expect(sent).toEqual([]);
    expect(marks).toEqual([]);

    await forwarding.wake(WORKSPACE);
    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m2", "t3-thread-1"),
    ]);
    expect(marks).toEqual(["m1", "m2"]);
  });

  it("sends nothing when the canvas is shared while the tool gets ready, and keeps the Room unread", async () => {
    let standing: "open" | "shared" = "open";
    const room = { folderPath: "canvas-1" } as unknown as Room;
    const rooms = () => ({
      roomOf: async () => room,
      open: () => standing === "open",
      standing: () => standing,
      asked: () => 0,
    });
    const { forwarding, sent, tool, marks } = setup([request("m1", 10), request("m2", 20)], {
      rooms,
    });
    const ready = deferred();
    // The tool opens its session late, then sends only what still goes.
    tool.forward.mockImplementation(async (input) => {
      await ready.promise;
      if (input.stillGoes && !input.stillGoes()) return "held";
      sent.push(input);
    });

    const pass = forwarding.wake(WORKSPACE);
    await vi.waitFor(() => expect(tool.forward).toHaveBeenCalledOnce());
    standing = "shared";
    ready.resolve();
    await pass;

    expect(sent).toEqual([]);
    expect(marks).toEqual([]);
    expect(tool.forward).toHaveBeenCalledOnce();

    // A listing finds the Room private: each request goes once, in order.
    standing = "open";
    await forwarding.wake(WORKSPACE);
    await forwarding.wake(WORKSPACE);
    expect(sent.map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m2", "t3-thread-1"),
    ]);
    expect(marks).toEqual(["m1", "m2"]);
  });
});
