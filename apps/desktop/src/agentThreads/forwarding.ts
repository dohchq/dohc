import { createHash } from "node:crypto";
import type { ChatAgentReader, LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { cliMessageId, cliThreadId } from "@dohc/workspace-operations/chats";
import { forwardedMessageText, type CliForThread } from "./forwardedText";
import type { AgentRooms } from "../workspaces/sharedRoomRequests";

// Forwarding (CONTEXT.md, ADR 0016): dohc gives a person's message to the
// agent's own thread when that message wakes the agent. The messages are the
// agent's unread requests, read as `dohc chat inbox` reads them, so forwarding
// reaches an agent under the conditions that reach it today. A message is read
// once the tool took it, so what is unread is what still waits.
//
// An agent's read place in a chat thread is one point in time. A message that
// reaches this computer later with an earlier time than that place stays
// unread until it is marked by name, so it is forwarded too. Each mark names
// the one message it is for.

/** How dohc gives a message to a tool that holds agent threads. */
export interface AgentThreadTool {
  /**
   * Gives the thread one message, and settles once the tool took it. "line"
   * puts it behind the thread's work, and "steer" hands it over during that
   * work. `forwardId` names the message for its whole life, so the tool can
   * refuse to take it twice. `stillGoes` is asked once the tool is ready,
   * just before the message goes. When it says no, nothing goes and forward
   * settles with "held".
   */
  forward(input: {
    threadId: string;
    message: string;
    how: "line" | "steer";
    forwardId: string;
    stillGoes?(): boolean;
  }): Promise<{ runId: string | null } | "held" | void>;
}

/** A message the tool took, for what follows it: the line in chat and the reminder. */
export interface ForwardedRequest {
  workspaceId: string;
  agent: ServedAgent;
  chatThreadId: string;
  messageId: string;
  /** The chat thread's last message order when the message went. */
  afterOrder: number;
  /** The tool's id for the work the message started, when it gave one. */
  runId: string | null;
}

/** An agent with a thread, as it serves one workspace. */
export interface ServedAgent {
  id: string;
  threadId: string;
  /** "own-chat" steers in the agent's own chat and puts the message in line elsewhere. */
  whileBusy: "line" | "own-chat" | "steer";
  note: string | null;
  /** How the agent reads its requests in this workspace: as an agent dohc does not start. */
  reader: Extract<ChatAgentReader, { kind: "connected" }>;
}

export interface ForwardingDependencies {
  /** dohc's CLI as a thread runs it. */
  cli: CliForThread;
  /** The workspace's name and its agents that have a thread and are on. Null when this computer no longer has the workspace. */
  workspace(workspaceId: string): Promise<{ name: string; agents: ServedAgent[] } | null>;
  chats: Pick<LinkedChatStore, "listAgentRequestsPage" | "markThreadReadByAgent" | "getThread">;
  /**
   * A workspace's Rooms for one pass. A request in a Room the agent takes no
   * part in stays unread, and nothing goes. While dohc can't check the Room,
   * later requests in its thread wait for the next pass too.
   */
  rooms?(workspaceId: string): Pick<AgentRooms, "roomOf" | "open" | "standing" | "asked">;
  /**
   * Waits on a workspace's Rooms until the returned function is called, while
   * a pass leaves a request for dohc to check its Room again.
   */
  waitRoom?(workspaceId: string): () => void;
  tool: AgentThreadTool;
  /**
   * What stopped an agent's messages in a workspace, and null once they reach
   * its thread again. `agentId` is null when dohc could not read the workspace.
   */
  onProblem(workspaceId: string, agentId: string | null, problem: unknown): void;
  /** The tool took a message. Forwarding does not wait for this, and a failure here does not undo that. */
  onForwarded?(forwarded: ForwardedRequest): void;
  /** How long to wait before each try after a failure. The last one repeats. */
  retryAfterMs?: readonly number[];
}

const RETRY_AFTER_MS = [5_000, 15_000, 60_000, 5 * 60_000] as const;
const PAGE = 50;

type Request = Awaited<ReturnType<LinkedChatStore["listAgentRequestsPage"]>>["requests"][number];

/**
 * The name one forwarded message keeps in one thread for its whole life, so a
 * second send of it there is no second message. A tool keeps that name only
 * as long as it chooses: T3 Code keeps it for one sign-in. The thread is part
 * of the name because T3 Code refuses, for good, a name it took for another
 * thread. A message that goes again after the agent was pointed at another
 * thread must be one the new thread can take.
 */
export function forwardIdOf(
  workspaceId: string,
  agentId: string,
  messageId: string,
  toolThreadId: string,
): string {
  return `dohc-${createHash("sha256").update([workspaceId, agentId, messageId, toolThreadId].join("\n")).digest("hex")}`;
}

export function createForwarding(dependencies: ForwardingDependencies) {
  const { chats } = dependencies;
  const retryAfterMs = dependencies.retryAfterMs ?? RETRY_AFTER_MS;
  // A workspace's messages go out one at a time. A wake during that work runs it once more.
  // `left` ends work for a workspace that left this computer: it sends nothing
  // more, reports nothing, and waits for no other try.
  const working = new Map<
    string,
    { again: boolean; stale: boolean; left: boolean; done: Promise<void> }
  >();
  const retries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>();
  const stuck = new Set<string>();
  // The messages the tool took that could not then be marked read, each by
  // its workspace, agent, and message. Such a message is not sent again, to
  // its thread or to one the agent was pointed at since: only its read marker
  // is tried again. dohc knows this until it stops. After a restart the
  // message goes again under its name for the thread the agent then has.
  const taken = new Set<string>();
  const MAX_TAKEN = 1_000;
  let stopped = false;
  // Each workspace whose last pass left a request until dohc checks its Room again.
  const roomWaits = new Map<string, () => void>();
  const waitOnRooms = (workspaceId: string, waits: boolean) => {
    const waiting = roomWaits.get(workspaceId);
    if (waits && !waiting) {
      const done = dependencies.waitRoom?.(workspaceId);
      if (done) roomWaits.set(workspaceId, done);
    } else if (!waits && waiting) {
      roomWaits.delete(workspaceId);
      waiting();
    }
  };

  const report = (workspaceId: string, agentId: string | null, problem: unknown) => {
    const key = `${workspaceId}\n${agentId ?? ""}`;
    if (problem === null) {
      if (!stuck.delete(key)) return;
    } else stuck.add(key);
    // A reporter that fails must not stop the next agent's messages or the next try.
    try {
      dependencies.onProblem(workspaceId, agentId, problem);
    } catch {}
  };

  const markRead = (workspaceId: string, agent: ServedAgent, request: Request) =>
    chats.markThreadReadByAgent({
      workspaceId,
      reader: agent.reader,
      threadId: request.threadId,
      upTo: { createdAtMs: request.createdAtMs, messageId: request.messageId },
    });

  /**
   * Walks the agent's unread requests, oldest first. A later page starts after
   * the last request met. False when `visit` ended the walk early.
   */
  async function eachUnread(
    workspaceId: string,
    agent: ServedAgent,
    visit: (request: Request) => Promise<boolean>,
  ): Promise<boolean> {
    let after: { createdAtMs: number; messageId: string } | undefined;
    for (;;) {
      const page = await chats.listAgentRequestsPage({
        workspaceId,
        reader: agent.reader,
        ...(after === undefined ? {} : { after }),
        limit: PAGE,
      });
      for (const request of page.requests) {
        if (!(await visit(request))) return false;
        after = { createdAtMs: request.createdAtMs, messageId: request.messageId };
      }
      if (!page.more || page.requests.length === 0) return true;
    }
  }

  /** False when the pass ended before the message went out. */
  async function forwardOne(
    workspace: { id: string; name: string },
    agent: ServedAgent,
    request: Request,
    live: () => boolean,
    rooms: Pick<AgentRooms, "roomOf" | "open" | "standing" | "asked"> | undefined,
    held: Set<string>,
  ): Promise<boolean> {
    if (!live()) return false;
    if (held.has(request.threadId)) return true;
    const key = [workspace.id, agent.id, request.messageId].join("\n");
    if (taken.has(key)) {
      await markRead(workspace.id, agent, request);
      taken.delete(key);
      return true;
    }
    const {
      thread,
      channel: threadChannel,
      messageCount,
    } = await chats.getThread({
      workspaceId: workspace.id,
      threadId: request.threadId,
    });
    const { channel } = request;
    const room = await rooms?.roomOf(request.threadId, thread);
    // The pass ended while it read the thread: nothing new goes out.
    if (!live()) return false;
    // Sharing is read again as the message goes.
    const goes = () => !rooms || rooms.open(room, request.createdAtMs);
    if (!goes()) {
      if (rooms!.standing(room) !== "open") held.add(request.threadId);
      return true;
    }
    const started = await dependencies.tool.forward({
      ...(rooms && { stillGoes: goes }),
      threadId: agent.threadId,
      how:
        // A mention in another agent's chat is not this agent's own chat.
        agent.whileBusy === "steer" ||
        (agent.whileBusy === "own-chat" && threadChannel?.agentId === agent.id)
          ? "steer"
          : "line",
      forwardId: forwardIdOf(workspace.id, agent.id, request.messageId, agent.threadId),
      message: forwardedMessageText({
        cli: dependencies.cli,
        workspace,
        agentId: agent.id,
        place:
          channel === null
            ? { kind: "file" }
            : channel.kind === "agent"
              ? threadChannel?.agentId === agent.id
                ? { kind: "own" }
                : { kind: "agent", name: channel.name }
              : { kind: "group", name: channel.name },
        thread: { id: cliThreadId(request.threadId), title: thread.title },
        messageId: cliMessageId(request.messageId),
        author: request.author.displayName,
        body: request.body,
        note: agent.note,
      }),
    });
    if (started === "held") {
      held.add(request.threadId);
      return true;
    }
    try {
      dependencies.onForwarded?.({
        workspaceId: workspace.id,
        agent,
        chatThreadId: request.threadId,
        messageId: request.messageId,
        afterOrder: messageCount - 1,
        runId: started?.runId ?? null,
      });
    } catch {}
    // The tool took it. A failure from here leaves it unread, and the next
    // try marks it read without sending it again.
    taken.add(key);
    if (taken.size > MAX_TAKEN) taken.delete(taken.values().next().value!);
    await markRead(workspace.id, agent, request);
    taken.delete(key);
    return true;
  }

  /**
   * Forwards what each agent has unread, while `live` holds, and tells `say`
   * what stopped an agent's messages or that they go again. False when
   * something stopped an agent's messages.
   */
  async function forwardUnread(
    workspaceId: string,
    live: () => boolean,
    say: (agentId: string | null, problem: unknown) => void,
  ): Promise<boolean> {
    let workspace: Awaited<ReturnType<ForwardingDependencies["workspace"]>>;
    try {
      workspace = await dependencies.workspace(workspaceId);
    } catch (error) {
      say(null, error);
      return false;
    }
    say(null, null);
    // An agent that no longer serves the workspace has nothing waiting there.
    const serving = new Set(workspace?.agents.map((agent) => agent.id));
    for (const key of [...stuck]) {
      const [stuckIn, agentId] = key.split("\n");
      if (stuckIn === workspaceId && agentId && !serving.has(agentId)) say(agentId, null);
    }
    if (!workspace) {
      waitOnRooms(workspaceId, false);
      return true;
    }
    let reached = true;
    const rooms = dependencies.rooms?.(workspaceId);
    const asked = rooms?.asked() ?? 0;
    for (const agent of workspace.agents) {
      try {
        const held = new Set<string>();
        const walked = await eachUnread(workspaceId, agent, (request) =>
          forwardOne({ id: workspaceId, name: workspace.name }, agent, request, live, rooms, held),
        );
        if (!walked) return reached;
        say(agent.id, null);
      } catch (error) {
        reached = false;
        say(agent.id, error);
      }
    }
    if (live()) waitOnRooms(workspaceId, (rooms?.asked() ?? 0) > asked);
    return reached;
  }

  /** Settles when the work it started, or joined, ends. */
  function wake(workspaceId: string, settingsChanged = false): Promise<void> {
    if (stopped) return Promise.resolve();
    const current = working.get(workspaceId);
    if (current) {
      current.again = true;
      current.stale ||= settingsChanged;
      return current.done;
    }
    clearTimeout(retries.get(workspaceId)?.timer);
    const work = { again: false, stale: false, left: false, done: Promise.resolve() };
    working.set(workspaceId, work);
    // A change to an agent's settings ends the pass at its next message, and
    // the next pass reads the agents again. So an agent turned off, or
    // pointed at another thread, gets nothing more from a pass that started
    // before the change. A chat write lets the pass go on, so writes that
    // keep coming cannot hold a message back.
    const live = () => !stopped && !work.stale && !work.left;
    const say = (agentId: string | null, problem: unknown) => {
      if (!work.left) report(workspaceId, agentId, problem);
    };
    work.done = (async () => {
      let reached = false;
      try {
        do {
          work.again = false;
          work.stale = false;
          reached = await forwardUnread(workspaceId, live, say);
        } while (work.again && !stopped && !work.left);
      } finally {
        // Work that began after this workspace left and came back is not this one's to end.
        if (working.get(workspaceId) === work) working.delete(workspaceId);
      }
      if (stopped || work.left) return;
      if (reached) {
        retries.delete(workspaceId);
        return;
      }
      const attempt = retries.get(workspaceId)?.attempt ?? 0;
      const timer = setTimeout(
        () => void wake(workspaceId),
        retryAfterMs[Math.min(attempt, retryAfterMs.length - 1)],
      );
      timer.unref?.();
      retries.set(workspaceId, { attempt: attempt + 1, timer });
    })();
    return work.done;
  }

  return {
    /**
     * Forwards what the workspace's agents have unread. Call it when a chat
     * write lands. After an agent's settings are saved, call it with
     * `settingsChanged`, so work that started before the change stops.
     */
    wake,
    /**
     * Marks the unread requests it meets as read without forwarding them. A
     * request that arrives after its last page stays unread, and is forwarded
     * once the agent is on. Call it before the agent is on, so no wake
     * forwards for the agent while it runs.
     */
    async setAside(workspaceId: string, agent: ServedAgent): Promise<void> {
      // Marking the last of a thread would leave a late message before it unread.
      const met: Request[] = [];
      await eachUnread(workspaceId, agent, async (request) => {
        met.push(request);
        return true;
      });
      for (const request of met) await markRead(workspaceId, agent, request);
    },
    /**
     * Ends a workspace's work and its wait to try again, and takes back its
     * problems. A message already handed to the tool still arrives. Call it
     * when the workspace leaves this computer.
     */
    leave(workspaceId: string): void {
      const work = working.get(workspaceId);
      if (work) {
        work.left = true;
        working.delete(workspaceId);
      }
      clearTimeout(retries.get(workspaceId)?.timer);
      retries.delete(workspaceId);
      waitOnRooms(workspaceId, false);
      for (const key of [...stuck]) {
        const [stuckIn, agentId] = key.split("\n");
        if (stuckIn === workspaceId) report(workspaceId, agentId || null, null);
      }
    },
    stop(): void {
      stopped = true;
      for (const { timer } of retries.values()) clearTimeout(timer);
      retries.clear();
      for (const workspaceId of [...roomWaits.keys()]) waitOnRooms(workspaceId, false);
    },
  };
}
