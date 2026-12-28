import { createHash, randomUUID } from "node:crypto";
import {
  agentHandle,
  forwardingAgents,
  type AgentWithThread,
  type DesktopUserSettings,
} from "../settings/userSettings";
import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { noticeAgentName } from "../agents/chatDispatchService";
import type { NoticeStore } from "../notices/noticeStore";
import { AGENT_WAITING_NOTICE_PREFIX } from "../notices/noticeTarget";
import { cliThreadId } from "@dohc/workspace-operations/chats";
import { subscribeChatWrites } from "../workspaces/chatWriteSignals";
import {
  anotherWorkspaceText,
  introductionText,
  quoted,
  reminderText,
  type CliForThread,
} from "./forwardedText";
import type { ForwardLedger } from "./forwardLedger";
import { T3CodeError } from "./t3Code";
import { createForwarding, type ForwardingDependencies, type ServedAgent } from "./forwarding";
import type { T3CodeConnection } from "./t3CodeConnection";
import type { RoomWorkspace } from "../workspaces/room";
import { agentRooms } from "../workspaces/sharedRoomRequests";
import type { AgentThreadLine } from "../ipc/contracts/agentThreads";
import { createThreadStates } from "./threadStates";
import type { RoomThreads, RoomWaits } from "./threadWaits";

// What the desktop does with agents that have a thread: it forwards each
// open workspace's messages to them when a chat write lands and when their
// settings change, and it connects a thread a person picks.

/** What forwarding needs to know about a workspace on this computer. */
export interface AgentThreadsWorkspace {
  name: string;
  /** The accounts this computer's person posts as there. */
  requesters: string[];
  /** Whether a post with no account is theirs. */
  unattributedCounts: boolean;
}

export interface AgentThreadsDependencies {
  /** dohc's CLI as a thread runs it. */
  cli: CliForThread;
  t3Code: T3CodeConnection;
  hasCanvasThreads?(): Promise<boolean>;
  chats: ForwardingDependencies["chats"] &
    Pick<LinkedChatStore, "listMessagesPage" | "listChannels" | "getChannelWireId">;
  /** A home as its Rooms are checked. A Room the agent takes no part in forwards nothing. */
  roomHome(workspaceId: string): RoomWorkspace | null;
  /** Asks for a home's shares to be listed again, when a pull keeps agents out of its Rooms until then. */
  relistRoom?(workspaceId: string): void;
  /** Waits on a home's Rooms until the returned function is called. */
  waitRoom?(workspaceId: string): () => void;
  /** Where the forwarded messages that wait for an answer are kept. */
  ledger: ForwardLedger;
  /** A workspace's lines changed: what each agent thread is doing with its last message. */
  onLines(workspaceId: string): void;
  onError?(error: unknown): void;
  nowMs?: () => number;
  readSettings(): Promise<Pick<DesktopUserSettings, "agents">>;
  /** Null when this computer no longer has the workspace. */
  workspace(workspaceId: string): AgentThreadsWorkspace | null;
  onProblem: ForwardingDependencies["onProblem"];
  notices: Pick<NoticeStore, "postNotice" | "withdraw" | "list">;
}

// Names one thing that waits, without saying what. It is its Notice's id too.
const waitId = (workspaceId: string, agentId: string, ...what: string[]) =>
  `${AGENT_WAITING_NOTICE_PREFIX}${agentId}:${createHash("sha256")
    .update(JSON.stringify([workspaceId, agentId, ...what]))
    .digest("hex")
    .slice(0, 40)}`;

function served(
  agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note">,
  workspace: AgentThreadsWorkspace,
): ServedAgent | null {
  // An agent whose name gives no handle cannot be named in chat or post as itself.
  const handle = agentHandle(agent.name);
  if (!handle) return null;
  return {
    id: agent.id,
    threadId: agent.thread.id,
    whileBusy: agent.whileBusy ?? "own-chat",
    note: agent.note ?? null,
    reader: {
      kind: "connected",
      agentId: agent.id,
      handle,
      requesters: workspace.requesters,
      unattributedCounts: workspace.unattributedCounts,
    },
  };
}

/**
 * Why an agent's messages wait, for Notices. `name` is null when dohc could
 * not read which agents the workspace has.
 */
export function forwardProblemWords(name: string | null, problem: unknown): string {
  const waits =
    name === null ? "Messages for your agents are waiting." : `Messages for ${name} are waiting.`;
  const why =
    problem instanceof T3CodeError
      ? problem.message
      : "dohc could not give them to the agent's thread.";
  // What needs the person says so. For the rest, dohc tries again by itself.
  const next =
    problem instanceof T3CodeError &&
    (problem.problem === "not-allowed" || problem.problem === "needs-more-access")
      ? "Open the agent in Settings to allow dohc."
      : "dohc tries again by itself.";
  return `${waits} ${why} ${next}`;
}

export function createAgentThreads(dependencies: AgentThreadsDependencies) {
  const nowMs = dependencies.nowMs ?? Date.now;
  const rooms = (workspaceId: string) =>
    agentRooms(dependencies.chats, workspaceId, () => dependencies.roomHome(workspaceId), {
      relist: () => dependencies.relistRoom?.(workspaceId),
    });
  /** The workspace's name and the agents dohc forwards its messages to. Null when this computer no longer has it. */
  const serving = async (workspaceId: string) => {
    const workspace = dependencies.workspace(workspaceId);
    if (!workspace) return null;
    const settings = await dependencies.readSettings();
    return {
      name: workspace.name,
      agents: forwardingAgents(settings, workspaceId).flatMap((agent) => {
        const reaching = served(agent, workspace);
        if (!reaching) return [];
        servedAt.set(reaching, turnedOn.get(pair(workspaceId, agent.id)) ?? 0);
        return [reaching];
      }),
    };
  };
  const states = createThreadStates({
    ledger: dependencies.ledger,
    tool: dependencies.t3Code,
    chats: dependencies.chats,
    // Only for an agent that still serves the workspace with the same thread.
    reminder: async (row) => {
      const agents = (await serving(row.workspaceId))?.agents ?? [];
      if (!agents.some((agent) => agent.id === row.agentId && agent.threadId === row.toolThreadId))
        return null;
      const { thread } = await dependencies.chats.getThread({
        workspaceId: row.workspaceId,
        threadId: row.chatThreadId,
      });
      const home = rooms(row.workspaceId);
      const room = await home.roomOf(row.chatThreadId, thread);
      // No reminder of work in a Room known to be shared. While dohc can't
      // check the Room, the reminder waits.
      const stillGoes = () => home.open(room);
      if (!stillGoes()) return home.standing(room) === "shared" ? null : "later";
      return {
        text: reminderText({
          cli: dependencies.cli,
          workspace: { id: row.workspaceId },
          agentId: row.agentId,
          thread: { id: cliThreadId(row.chatThreadId), title: thread.title },
        }),
        stillGoes,
      };
    },
    onChange: (workspaceId) => {
      dependencies.onLines(workspaceId);
      noticeWaits(workspaceId);
    },
    onError: dependencies.onError,
    nowMs,
  });
  const posted = new Map<string, Map<string, string | undefined>>();
  let noticing: Promise<void> = Promise.resolve();
  const noticeWaits = (workspaceId: string): void => {
    noticing = noticing
      .then(async () => {
        const ids =
          posted.get(workspaceId) ??
          new Map(
            (await dependencies.notices.list()).notices
              .filter(
                (row) =>
                  row.store === "local" &&
                  row.workspaceId === workspaceId &&
                  row.noticeId.startsWith(AGENT_WAITING_NOTICE_PREFIX),
              )
              .map((row) => [
                row.noticeId,
                row.target?.thread === undefined
                  ? undefined
                  : `${row.noticeId.slice(AGENT_WAITING_NOTICE_PREFIX.length).split(":")[0]}:${row.target.thread}`,
              ]),
          );
        posted.set(workspaceId, ids);
        const { agents } = await dependencies.readSettings();
        const pending = new Set(states.pending(workspaceId));
        const waits = new Map(
          states
            .lines(workspaceId)
            .filter((line) => line.threadWaiting && line.questionId !== null)
            .map((line) => [waitId(workspaceId, line.agentId, line.questionId!), line]),
        );
        for (const [id, waiter] of ids)
          if (!waits.has(id) && !(waiter !== undefined && pending.has(waiter))) {
            await dependencies.notices.withdraw(id);
            ids.delete(id);
          }
        for (const [id, line] of waits) {
          if (ids.has(id)) continue;
          await dependencies.notices.postNotice({
            workspaceId,
            noticeId: id,
            kind: "agent-run",
            title: `${noticeAgentName(agents[line.agentId]?.name)} is waiting for your answer`,
            body: "",
            target: { thread: line.chatThreadId },
            onlyHere: true,
          });
          ids.set(id, `${line.agentId}:${line.chatThreadId}`);
        }
      })
      .catch((error: unknown) => dependencies.onError?.(error));
  };
  const forwarding = createForwarding({
    cli: dependencies.cli,
    tool: dependencies.t3Code,
    chats: dependencies.chats,
    rooms,
    ...(dependencies.waitRoom && { waitRoom: dependencies.waitRoom }),
    onProblem: dependencies.onProblem,
    workspace: serving,
    onForwarded: (forwarded) => {
      // The workspace was turned on for the agent again after this message
      // went out. What the agent had there was set aside then, so the message
      // gets no line and no reminder.
      const turns = turnedOn.get(pair(forwarded.workspaceId, forwarded.agent.id)) ?? 0;
      if ((servedAt.get(forwarded.agent) ?? turns) !== turns) return;
      states.forwarded({
        workspaceId: forwarded.workspaceId,
        agentId: forwarded.agent.id,
        chatThreadId: forwarded.chatThreadId,
        toolThreadId: forwarded.agent.threadId,
        messageId: forwarded.messageId,
        afterOrder: forwarded.afterOrder,
        forwardedAtMs: nowMs(),
        runId: forwarded.runId,
      });
      // The agent may have been pointed at another thread, turned off, or
      // removed while the tool took this message. Its line then goes at once.
      void dropLinesNoAgentHas().catch((error: unknown) => dependencies.onError?.(error));
    },
  });
  // A line is for an agent dohc forwards to. One that was turned off, removed,
  // or pointed at another thread has none.
  const dropLinesNoAgentHas = async () => {
    const settings = await dependencies.readSettings();
    await states.forget(
      (row) =>
        !forwardingAgents(settings, row.workspaceId).some(
          (agent) => agent.id === row.agentId && agent.thread.id === row.toolThreadId,
        ),
    );
  };
  const pair = (workspaceId: string, agentId: string) => `${workspaceId}\n${agentId}`;
  // How many times each workspace has been turned on for an agent. A pass
  // keeps, for each agent it reads, the count it began with.
  const turnedOn = new Map<string, number>();
  const servedAt = new WeakMap<ServedAgent, number>();
  /** The agent as its thread is reached from a workspace. Throws when dohc cannot connect the thread. */
  const reached = (
    workspaceId: string,
    agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note">,
  ) => {
    const workspace = dependencies.workspace(workspaceId);
    if (!workspace) throw new Error("This computer no longer has this workspace.");
    // The thread replies with a command that names dohc's program. Without
    // one it could not reply, so dohc connects nothing.
    if (dependencies.cli.program === null) {
      const { refused } = dependencies.cli;
      throw new Error(
        refused === undefined
          ? "dohc cannot connect a thread, because it cannot find its own program."
          : `dohc cannot connect a thread from where it is installed. The path of its folder has ${quoted(refused)}, which a command cannot carry safely. Install dohc in a folder whose path has none.`,
      );
    }
    const reaching = served(agent, workspace);
    if (!reaching) throw new Error("Give this agent a name with a letter or digit.");
    return reaching;
  };
  /** Tells a thread what dohc will send it. Rejects when the tool does not take it. */
  const introduce = (threadId: string, agentName: string, severalWorkspaces = false) =>
    dependencies.t3Code.forward({
      threadId,
      how: "line",
      message: introductionText({ cli: dependencies.cli, agentName, severalWorkspaces }),
      // One introduction for each time a person connects this thread as this agent.
      forwardId: `dohc-intro-${randomUUID()}`,
    });
  const watched = new Map<string, () => void>();
  // Whether any agent had a thread when dohc last looked. Null before the first look.
  let hadThreadAgent: boolean | null = null;
  // dohc drops its sign-in when the last agent that needs it is removed
  // (ADR 0016). At the first look nothing was there before, so a sign-in no
  // agent needs is dropped then too. A drop that fails is tried at the next
  // change. One look runs at a time, in order, so an older look cannot
  // overwrite what a newer one saw.
  let looking: Promise<void> = Promise.resolve();
  const keepOrDropSignIn = (): void => {
    looking = looking
      .then(async () => {
        const { agents } = await dependencies.readSettings();
        const has =
          Object.values(agents).some((agent) => agent.thread !== undefined) ||
          (await dependencies.hasCanvasThreads?.()) === true;
        if (!has && hadThreadAgent !== false) await dependencies.t3Code.forget();
        hadThreadAgent = has;
      })
      .catch(() => undefined);
  };

  return {
    /** Forwards this workspace's messages from now on. Call it when the workspace opens. */
    watch(workspaceId: string): void {
      if (!watched.has(workspaceId))
        watched.set(
          workspaceId,
          subscribeChatWrites(workspaceId, () => {
            void forwarding.wake(workspaceId);
            // A reply takes its line away at once.
            void states.check(workspaceId);
          }),
        );
      if (hadThreadAgent === null) keepOrDropSignIn();
      void forwarding.wake(workspaceId);
      void states.check(workspaceId);
    },
    /** What each agent thread is doing with the last message forwarded from each of the workspace's chat threads. */
    lines: (workspaceId: string): AgentThreadLine[] => states.lines(workspaceId),
    /** What waits on the person in the threads that have a message from the workspace's chats in hand. */
    async waits(workspaceId: string): Promise<RoomWaits> {
      const { agents } = await dependencies.readSettings();
      const followed = (await states.followed())?.filter((row) => row.workspaceId === workspaceId);
      const waiting = new Map<string, RoomWaits["waiting"][number]>();
      for (const { toolThreadId, agentId, chatThreadId, asks } of followed ?? []) {
        if (!asks) continue;
        const requestId = asks.questionId;
        const id = waitId(
          workspaceId,
          agentId,
          ...(requestId === null ? ["in-tool", toolThreadId, asks.what] : [requestId]),
        );
        waiting.set(id, {
          id,
          source: { from: "room", chatThreadId, agentId },
          title: noticeAgentName(agents[agentId]?.name),
          requestId,
          sinceMs: Math.min(asks.sinceMs, waiting.get(id)?.sinceMs ?? asks.sinceMs),
          toolThreadId,
        });
      }
      const waits = [...waiting.values()];
      const sources = waits.flatMap(({ source }) => (source.from === "room" ? [source] : []));
      const byThread = Map.groupBy(sources, (source) => source.chatThreadId);
      await Promise.all(
        [...byThread].map(async ([threadId, group]) => {
          try {
            const { thread } = await dependencies.chats.getThread({ workspaceId, threadId });
            const { channelId } = thread;
            if (typeof channelId !== "string" || !channelId) return;
            for (const source of group) source.channelId = channelId;
          } catch {
            // A missing chat leaves the wait answerable without a canvas location.
          }
        }),
      );
      return {
        waiting: waits,
        complete: followed?.every((row) => row.heard) ?? false,
      };
    },
    /** The threads with a message from any workspace's chats in hand, with when the newest went there, and the questions that have a Notice from here. */
    async roomThreads(): Promise<RoomThreads> {
      const followed = (await states.followed()) ?? [];
      const following = new Map<string, number>();
      for (const { toolThreadId, forwardedAtMs } of followed)
        following.set(toolThreadId, Math.max(forwardedAtMs, following.get(toolThreadId) ?? 0));
      return {
        following,
        telling: new Set(
          followed.flatMap(({ line }) => (line?.threadWaiting && line.questionId) || []),
        ),
      };
    },
    /** Asks the tool now what a workspace's agent threads are doing, as after the person answered a thread's question. */
    look(workspaceId: string): void {
      void states.check(workspaceId);
    },
    /** Stops forwarding a workspace's messages. Call it when the workspace leaves this computer. */
    unwatch(workspaceId: string): void {
      watched.get(workspaceId)?.();
      watched.delete(workspaceId);
      forwarding.leave(workspaceId);
      void states
        .forget((row) => row.workspaceId === workspaceId)
        .catch((error: unknown) => dependencies.onError?.(error));
    },
    /** Tries a workspace's waiting messages again now. */
    retry(workspaceId: string): void {
      if (watched.has(workspaceId)) void forwarding.wake(workspaceId);
    },
    canvasLinksChanged: keepOrDropSignIn,
    /** Call it after settings are saved, so work that started before the change stops. */
    settingsChanged(): void {
      keepOrDropSignIn();
      void dropLinesNoAgentHas().catch((error: unknown) => dependencies.onError?.(error));
      for (const workspaceId of watched.keys()) void forwarding.wake(workspaceId, true);
    },
    /**
     * Readies a thread to serve a workspace as an agent, before the agent is
     * saved as on: sets aside what the agent has unread there, then tells the
     * thread what dohc will send it. Rejects when T3 Code does not take the
     * introduction, so nothing is saved for a thread dohc cannot message.
     */
    async connect(
      workspaceId: string,
      agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note">,
    ): Promise<void> {
      const reaching = reached(workspaceId, agent);
      await forwarding.setAside(workspaceId, reaching);
      await introduce(reaching.threadId, agent.name);
    },
    /**
     * Readies another thread for an agent that already serves a workspace,
     * before the agent is saved with it: tells the thread what dohc will send
     * it. Nothing is set aside. A message that still waits for the agent goes
     * to the new thread once it is saved, as when the old thread was gone
     * from the tool. The new thread gets every workspace the agent forwards
     * from, so the introduction says when that is more than one. Rejects when
     * T3 Code does not take the introduction.
     */
    async change(
      workspaceId: string,
      agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note" | "workspaces">,
    ): Promise<void> {
      await introduce(
        reached(workspaceId, agent).threadId,
        agent.name,
        (agent.workspaces?.length ?? 0) > 1,
      );
    },
    /**
     * Marks read, without forwarding, what the agent has unread in a
     * workspace that is being turned on for its thread, as connecting does.
     * A pass that began before this gives its messages no line.
     */
    async setAside(
      workspaceId: string,
      agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note">,
    ): Promise<void> {
      const reaching = reached(workspaceId, agent);
      const turning = pair(workspaceId, agent.id);
      turnedOn.set(turning, (turnedOn.get(turning) ?? 0) + 1);
      await forwarding.setAside(workspaceId, reaching);
    },
    /**
     * Tells the thread an agent has that it now gets one more workspace's
     * messages. Rejects when T3 Code does not take that.
     */
    async tellOfWorkspace(
      workspaceId: string,
      agent: Pick<AgentWithThread, "id" | "name" | "thread" | "whileBusy" | "note">,
    ): Promise<void> {
      const reaching = reached(workspaceId, agent);
      const workspaceName = dependencies.workspace(workspaceId)?.name ?? "";
      await dependencies.t3Code.forward({
        threadId: reaching.threadId,
        how: "line",
        message: anotherWorkspaceText({ agentName: agent.name, workspaceName }),
        // One for each time a person adds this workspace.
        forwardId: `dohc-workspace-${randomUUID()}`,
      });
    },
    stop(): void {
      states.stop();
      forwarding.stop();
      for (const unsubscribe of watched.values()) unsubscribe();
      watched.clear();
    },
  };
}
