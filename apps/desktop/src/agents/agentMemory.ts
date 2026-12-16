import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { atomicWriteFile, type DurableFileOperations } from "../atomicReplaceFile";
import { profileTool, ToolSessionId, type ProfileTool } from "./agentToolCatalog";

const Memory = z.object({
  workspaceId: z.string(),
  agentId: z.string(),
  roomId: z.string().optional(),
  memoryId: z.string(),
  sessionId: ToolSessionId,
  given: z.array(z.string()),
  busy: z.string().optional(),
  // The person picked this session in Settings, so its first message resumes it.
  adopted: z.literal(true).optional(),
});
type Memory = z.infer<typeof Memory>;

/**
 * The id an agent's thread in one workspace is kept under. For a tool whose
 * thread follows its launch, another folder or launch arguments start a new
 * thread. An agent saved before Add agent named its memory has "".
 */
export function agentMemoryId(
  memory: string | undefined,
  profile: { tool: ProfileTool; arguments?: readonly string[] },
  rootPath: string,
): string {
  return profileTool(profile.tool).threadFollowsLaunch
    ? `${memory ?? ""} ${createHash("sha256")
        .update(JSON.stringify([rootPath, profile.arguments ?? []]))
        .digest("hex")}`
    : (memory ?? "");
}

export interface MemoryTurn {
  sessionId: string;
  resume: boolean;
}

/**
 * Each agent's Claude Code, Codex, or OpenCode session per workspace, kept only on this computer.
 * A new `memory` id in the agent's settings starts a new session.
 */
export interface AgentMemory {
  /** Saves the message as given to the session before its run starts. Null when the session has it already. */
  take(input: {
    workspaceId: string;
    agentId: string;
    memoryId: string;
    roomId?: string;
    triggerMessageId: string;
  }): Promise<MemoryTurn | null>;
  /**
   * The session's run ended. A session still busy from an earlier dohc starts over, as its runner can outlive dohc.
   * Codex names a session itself in its first run, so `named` replaces the id dohc made.
   */
  finish(workspaceId: string, agentId: string, sessionId: string, named?: string): Promise<void>;
  /** The run never started, so the session never got its message. */
  release(
    workspaceId: string,
    agentId: string,
    sessionId: string,
    triggerMessageId: string,
  ): Promise<void>;
  /** Drops the session, so the next run starts a new one. */
  forget(workspaceId: string, agentId: string, sessionId: string): Promise<void>;
  /** The session this agent holds in the workspace, and whether a run of this dohc has it now. */
  held(
    workspaceId: string,
    agentId: string,
    memoryId: string,
  ): Promise<{ sessionId: string; started: boolean; running: boolean } | null>;
  /**
   * The sessions agents hold in the workspace, with each agent. `agents` maps
   * each agent that keeps a thread to its memory id, so a record an agent no
   * longer uses holds nothing.
   */
  holders(workspaceId: string, agents: ReadonlyMap<string, string>): Promise<Map<string, string>>;
  /**
   * Gives the agent this workspace's session: one the person picked, or with
   * null none, so the next message starts one. Refused while a run has the
   * agent's session here, and for a session another of `agents` holds here.
   * `beforeWrite` runs last and can still refuse.
   */
  choose(input: {
    workspaceId: string;
    agentId: string;
    memoryId: string;
    sessionId: string | null;
    agents: ReadonlyMap<string, string>;
    beforeWrite: () => void;
  }): Promise<void>;
}

const holds = (memory: Memory, workspaceId: string, agents: ReadonlyMap<string, string>) =>
  memory.workspaceId === workspaceId && agents.get(memory.agentId) === memory.memoryId;

export function createAgentMemory(
  path: () => string,
  fileOperations?: DurableFileOperations,
): AgentMemory {
  const instance = randomUUID();
  let loaded: Promise<Memory[]> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  const change = <Result>(update: (memories: Memory[]) => [Memory[] | null, Result]) => {
    const next = writes.then(async () => {
      const memories = await (loaded ??= read(path()));
      const [changed, result] = update(memories);
      if (changed === null) return result;
      const destination = path();
      await mkdir(dirname(destination), { recursive: true });
      await atomicWriteFile(destination, JSON.stringify(changed), fileOperations);
      memories.splice(0, memories.length, ...changed);
      return result;
    });
    writes = next.catch(() => {
      loaded = null;
    });
    return next;
  };
  const others = (memories: Memory[], workspaceId: string, agentId: string, roomId?: string) =>
    memories.filter(
      (each) =>
        each.workspaceId !== workspaceId || each.agentId !== agentId || each.roomId !== roomId,
    );
  const withSession = (
    workspaceId: string,
    agentId: string,
    sessionId: string,
    replace: (memory: Memory) => Memory[],
  ) =>
    change((memories) => {
      const found = memories.find(
        (each) =>
          each.workspaceId === workspaceId &&
          each.agentId === agentId &&
          each.sessionId === sessionId,
      );
      return [
        found ? [...others(memories, workspaceId, agentId, found.roomId), ...replace(found)] : null,
        undefined,
      ];
    });
  return {
    take: ({ workspaceId, agentId, memoryId, roomId, triggerMessageId }) =>
      change((memories) => {
        const found = memories.find(
          (each) =>
            each.workspaceId === workspaceId &&
            each.agentId === agentId &&
            each.memoryId === memoryId &&
            each.roomId === roomId,
        );
        if (found?.given.includes(triggerMessageId)) return [null, null];
        const memory =
          found && (found.busy === undefined || found.busy === instance)
            ? found
            : { workspaceId, agentId, memoryId, roomId, sessionId: randomUUID(), given: [] };
        const next = {
          ...memory,
          given: [...memory.given, triggerMessageId],
          busy: instance,
        };
        return [
          [...others(memories, workspaceId, agentId, roomId), next],
          {
            sessionId: memory.sessionId,
            resume: memory.adopted === true || memory.given.length > 0,
          },
        ];
      }),
    finish: (workspaceId, agentId, sessionId, named) =>
      withSession(workspaceId, agentId, sessionId, ({ busy: _ended, ...memory }) => [
        { ...memory, sessionId: named ?? memory.sessionId },
      ]),
    release: (workspaceId, agentId, sessionId, triggerMessageId) =>
      withSession(workspaceId, agentId, sessionId, ({ busy: _ended, ...memory }) => [
        { ...memory, given: memory.given.filter((given) => given !== triggerMessageId) },
      ]),
    forget: (workspaceId, agentId, sessionId) =>
      withSession(workspaceId, agentId, sessionId, () => []),
    held: (workspaceId, agentId, memoryId) =>
      change((memories) => {
        const found = memories.find(
          (each) =>
            each.workspaceId === workspaceId &&
            each.agentId === agentId &&
            each.memoryId === memoryId &&
            each.roomId === undefined,
        );
        return [
          null,
          found
            ? {
                sessionId: found.sessionId,
                started: found.adopted === true || found.given.length > 0,
                running: found.busy === instance,
              }
            : null,
        ];
      }),
    holders: (workspaceId, agents) =>
      change((memories) => [
        null,
        new Map(
          memories
            .filter((each) => holds(each, workspaceId, agents))
            .map((each) => [each.sessionId, each.agentId]),
        ),
      ]),
    choose: ({ workspaceId, agentId, memoryId, sessionId, agents, beforeWrite }) =>
      change((memories) => {
        if (
          sessionId &&
          memories.some((each) => each.roomId !== undefined && each.sessionId === sessionId)
        )
          throw new Error("This conversation belongs to a room.");
        const mine = memories.find(
          (each) =>
            each.workspaceId === workspaceId &&
            each.agentId === agentId &&
            each.roomId === undefined,
        );
        if (mine?.busy === instance)
          throw new Error("This agent is working in this workspace. Try again when it finishes.");
        if (
          sessionId !== null &&
          memories.some(
            (each) =>
              each.sessionId === sessionId &&
              each.agentId !== agentId &&
              holds(each, workspaceId, agents),
          )
        )
          throw new Error("Another agent already continues this conversation.");
        beforeWrite();
        // An agent whose settings changed would get the conversation back if
        // they changed back, so its old record goes too.
        const rest = others(memories, workspaceId, agentId).filter(
          (each) =>
            sessionId === null || each.workspaceId !== workspaceId || each.sessionId !== sessionId,
        );
        return [
          sessionId === null
            ? rest
            : [...rest, { workspaceId, agentId, memoryId, sessionId, given: [], adopted: true }],
          undefined,
        ];
      }),
  };
}

async function read(path: string): Promise<Memory[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = z.array(Memory).safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {}
  await rename(path, `${path}.damaged`);
  return [];
}
