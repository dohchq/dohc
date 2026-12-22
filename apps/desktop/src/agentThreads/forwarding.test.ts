import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createForwarding,
  forwardIdOf,
  type AgentThreadTool,
  type ForwardingDependencies,
  type ServedAgent,
} from "./forwarding";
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

/** Chats that keep each agent's read place in a thread the way the engine does: it only moves forward. */
function fakeChats(requests: Request[]) {
  const read = new Map<string, { createdAtMs: number; messageId: string }>();
  const place = (reader: ServedAgent["reader"], threadId: string) =>
    `${reader.agentId}
${threadId}`;
  const marks: string[] = [];
  let failMark = false;
  let beforeThread: () => Promise<void> = async () => {};
  const chats = {
    listAgentRequestsPage: async (input: Parameters<Chats["listAgentRequestsPage"]>[0]) => {
      const rows = requests
        .filter(
          (row) =>
            after(row, read.get(place(input.reader as ServedAgent["reader"], row.threadId))) &&
            after(row, input.after),
        )
        .sort((a, b) => a.createdAtMs - b.createdAtMs || a.messageId.localeCompare(b.messageId));
      const limit = input.limit ?? 50;
      return { requests: rows.slice(0, limit), more: rows.length > limit };
    },
    markThreadReadByAgent: async (input: Parameters<Chats["markThreadReadByAgent"]>[0]) => {
      if (failMark) throw new Error("the engine is busy");
      const key = place(input.reader as ServedAgent["reader"], input.threadId);
      if (after(input.upTo, read.get(key))) read.set(key, input.upTo);
      marks.push(input.upTo.messageId);
    },
    getThread: async (input: Parameters<Chats["getThread"]>[0]) => {
      await beforeThread();
      return {
        messageCount: 7,
        thread: {
          id: input.threadId,
          title: `title of ${input.threadId}`,
          ...(input.threadId === "thread-file"
            ? { linkedFile: { pathHint: "plans/release.md" } }
            : {}),
        },
        channel:
          input.threadId === "thread-a"
            ? { kind: "agent", agentId: "chief" }
            : input.threadId === "thread-research"
              ? { kind: "agent", agentId: "research" }
              : input.threadId === "thread-file"
                ? null
                : { kind: "channel" },
      };
    },
  };
  return {
    chats: chats as unknown as Chats,
    marks,
    failMarks: (fail: boolean) => {
      failMark = fail;
    },
    holdThread: (hold: () => Promise<void>) => {
      beforeThread = hold;
    },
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

  it("waits on the home's Rooms while a pass leaves a request for dohc to check, and stops once none does", async () => {
    let checked = false;
    const done = vi.fn();
    const waitRoom = vi.fn((_workspaceId: string) => done);
    const { forwarding, sent } = setup([request("m1", 10)], {
      rooms: doubtedRooms(() => checked),
      waitRoom,
    });

    await forwarding.wake(WORKSPACE);
    await forwarding.wake(WORKSPACE);
    expect(waitRoom).toHaveBeenCalledExactlyOnceWith(WORKSPACE);
    expect(done).not.toHaveBeenCalled();
    // A workspace that leaves waits on nothing.
    forwarding.leave(WORKSPACE);
    expect(done).toHaveBeenCalledOnce();

    await forwarding.wake(WORKSPACE);
    expect(waitRoom).toHaveBeenCalledTimes(2);
    checked = true;
    await forwarding.wake(WORKSPACE);
    expect(sent).toHaveLength(1);
    expect(done).toHaveBeenCalledTimes(2);
  });

  let gone = false;
  it.each([
    ["it stops", (forwarding: ReturnType<typeof createForwarding>) => forwarding.stop()],
    [
      "its workspace is gone from this computer",
      async (forwarding: ReturnType<typeof createForwarding>) => {
        gone = true;
        await forwarding.wake(WORKSPACE);
      },
    ],
  ])("stops waiting on a home's Rooms once %s", async (_, end) => {
    gone = false;
    const done = vi.fn();
    const { forwarding } = setup([request("m1", 10)], {
      rooms: doubtedRooms(() => false),
      waitRoom: () => done,
      workspace: async () => (gone ? null : { name: "Launch", agents: [agent] }),
    });
    await forwarding.wake(WORKSPACE);
    expect(done).not.toHaveBeenCalled();
    await end(forwarding);
    expect(done).toHaveBeenCalledOnce();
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

  it.each([
    ["a pull starts", "unchecked"],
    ["the canvas is shared", "shared"],
  ] as const)(
    "sends nothing from a Room when %s while the tool gets ready, and keeps it unread",
    async (_what, then) => {
      let standing: "open" | "shared" | "unchecked" = "open";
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
      let ready = () => {};
      const readying = new Promise<void>((resolve) => (ready = resolve));
      // The tool opens its session late, then sends only what still goes.
      tool.forward.mockImplementation(async (input) => {
        await readying;
        if (input.stillGoes && !input.stillGoes()) return "held";
        sent.push(input);
      });

      const pass = forwarding.wake(WORKSPACE);
      await vi.waitFor(() => expect(tool.forward).toHaveBeenCalledOnce());
      standing = then;
      ready();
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
    },
  );
});
