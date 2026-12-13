import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createForwarding,
  forwardIdOf,
  type AgentThreadTool,
  type ForwardingDependencies,
  type ServedAgent,
} from "./forwarding";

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
    forward: vi.fn(async (input: Sent): Promise<{ runId: string | null } | void> => {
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

  it("shows the helper how to resolve the actual work links in this workspace", async () => {
    const ref = "--" + "A".repeat(41);
    const instruction = "Fix the role and keep my shift.";
    const { forwarding, sent } = setup([
      request("m1", 1, { body: `${instruction}\n@[work:${ref}]` }),
      request("m2", 2, { body: `\`@[work:${ref}]\` and @[work:invalid]` }),
    ]);
    await forwarding.wake(WORKSPACE);
    expect(sent[0]!.message).toContain(instruction);
    expect(sent[0]!.message).toContain(
      `dohc links work --workspace ws-1 --agent-id chief --json -- ${ref}`,
    );
    expect(sent[0]!.message).toContain("recordId");
    expect(sent[1]!.message).not.toContain("dohc links work");
  });

  it("marks a message read even when what follows a forward fails", async () => {
    const { forwarding, marks, problems } = setup([request("m1", 10)], {
      onForwarded: () => {
        throw new Error("the ledger is damaged");
      },
    });

    await forwarding.wake(WORKSPACE);

    expect(marks).toEqual(["m1"]);
    expect(problems).toEqual([]);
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

  it("sends a message again under the same id after a restart, when it was never marked read", async () => {
    const before = setup([request("m1", 10)], { retryAfterMs: [60_000] });
    before.failMarks(true);
    await before.forwarding.wake(WORKSPACE);
    before.forwarding.stop();

    // A new forwarder does not know the tool took it. The tool tells by the id.
    before.failMarks(false);
    const after = setup([], { retryAfterMs: [60_000], chats: before.chats });
    await after.forwarding.wake(WORKSPACE);

    expect([...before.sent, ...after.sent].map((message) => message.forwardId)).toEqual([
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
      forwardIdOf(WORKSPACE, "chief", "m1", "t3-thread-1"),
    ]);
    // This time it is marked read, and it goes no more.
    expect(before.marks).toEqual(["m1"]);
    await after.forwarding.wake(WORKSPACE);
    expect(after.sent).toHaveLength(1);
    after.forwarding.stop();
  });

  it("gives an agent nothing more once it is turned off or pointed at another thread", async () => {
    let agents: ServedAgent[] = [agent];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { forwarding, sent, tool } = setup(
      [request("m1", 10), request("m2", 20), request("m3", 30)],
      { workspace: async () => ({ name: "Launch", agents }) },
    );
    tool.forward.mockImplementationOnce(async (input) => {
      await held;
      sent.push(input);
    });

    const first = forwarding.wake(WORKSPACE);
    await vi.waitFor(() => expect(tool.forward).toHaveBeenCalledTimes(1));
    agents = [{ ...agent, threadId: "t3-thread-new" }];
    const changed = forwarding.wake(WORKSPACE, true);
    release();
    await Promise.all([first, changed]);

    expect(sent.map((message) => message.threadId)).toEqual([
      "t3-thread-1",
      "t3-thread-new",
      "t3-thread-new",
    ]);

    agents = [];
    await forwarding.wake(WORKSPACE);
    expect(sent).toHaveLength(3);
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

  it("sends nothing and waits for nothing once stopped", async () => {
    vi.useFakeTimers();
    const { forwarding, tool } = setup([request("m1", 10)]);
    tool.forward.mockRejectedValue(new Error("down"));

    await forwarding.wake(WORKSPACE);
    expect(vi.getTimerCount()).toBe(1);
    forwarding.stop();
    expect(vi.getTimerCount()).toBe(0);
    await forwarding.wake(WORKSPACE);

    expect(tool.forward).toHaveBeenCalledTimes(1);
  });
});
