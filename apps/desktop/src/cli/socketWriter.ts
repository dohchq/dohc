import type { CliActor, CliReportedAgent } from "@dohc/cli/protocol";
import type { ChangeAuthor as LiveChangeAuthor } from "@dohc/workspace-contracts/change-author";
import { UNNAMED_AGENT_ID, type ChangeAuthor } from "@dohc/workspace-contracts/engine";
import { createLocalChangeAuthor } from "@dohc/workspace-core";
import type { AutomationPressActor } from "@dohc/workspace-engine-client";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import type { PersonWriter } from "../workspaces/chatWrites";
import type { Room } from "../workspaces/room";
import type { LiveDocumentEditOrigin } from "../workspaces/engineYDocSessionIpc";
import type { LocalDatasetAgent } from "../workspaces/localDatasetHost";
import type { CliConnectedAgent, CliRunCaller } from "./cliServer";

// Who a request through the CLI socket writes as, decided once when the
// socket admits it.
export interface SocketWriter {
  // A request from the run dohc dispatched is that run's agent, whatever
  // actor it claimed. So is every request while a run an automation started
  // holds the slot, as disk edits during the run are: an agent that names
  // itself a person would otherwise write at depth 0 and start the chain
  // over. So is a request carrying a run's secret, even for a run no longer
  // live. Any other request is the actor it claimed.
  readonly actor: CliActor;
  // The agent the request's edits are recorded as, whatever actor it
  // claimed: a person types in the window, never through this socket.
  readonly agent: {
    // An agent you run is its id, even while a run holds the workspace. A
    // run dohc dispatched is its agent, so the run's edits and replies are
    // one actor. Any other agent is the unnamed agent: a name it gives
    // itself is only a claim, and History names an agent id by your
    // Settings.
    readonly kind: "connected" | "run" | "unnamed";
    readonly id: string;
    // The person this computer's agents work for.
    readonly onBehalfOf: string;
    // The chain depth of the run holding the slot, or 0. Every agent writes
    // at it, so an automation that woke an agent and the agent cannot start
    // each other forever.
    readonly depth: number;
    // The run the agent's writes name: the one holding the slot, unless the
    // agent is one you run, the run is the runner's self-test, or a person
    // started the run in a Room and the agent can't prove it is that run. A
    // Room's run proves itself with its run secret, and is kept off the
    // person's own dohc servers, so another agent writing then is not the
    // run, and the run's Undo run must not take its work.
    readonly runId: string | null;
    // The Room whose own run this is, which it works in.
    readonly room?: Room;
  };
}

export function admitWriter(input: {
  claim: CliActor;
  connected: CliConnectedAgent | undefined;
  run: CliRunCaller | undefined;
  slot: AgentRunSlot;
  personId: string;
  // The caller carries a run's secret, for a live run in any home or for
  // none that is running now.
  runSecret?: boolean;
}): SocketWriter {
  const { claim, connected, run, slot, personId } = input;
  const depth = slot?.run.depth ?? 0;
  return {
    actor: run !== undefined || depth > 0 || input.runSecret ? "agent" : claim,
    agent: {
      kind: connected ? "connected" : run ? "run" : "unnamed",
      id: connected?.agentId ?? run?.agentId ?? UNNAMED_AGENT_ID,
      onBehalfOf: personId,
      depth,
      runId:
        connected ||
        !slot ||
        slot.run.dispatch === "self-test" ||
        (!run && !!slot.run.room && depth === 0)
          ? null
          : slot.run.agentRunId,
      ...(run && slot?.run.room && { room: slot.run.room }),
    },
  };
}

// The name the unnamed agent gave, a label History shows and nothing reads
// as an id. An agent you run and a run's agent go by their Settings names.
function unnamedName(writer: SocketWriter, agentName: string | undefined) {
  return agentName !== undefined && writer.agent.kind === "unnamed" ? { agentName } : {};
}

// A document edit through this socket: always the agent's.
export function editOrigin(writer: SocketWriter, agentName?: string): LiveDocumentEditOrigin {
  const { agent } = writer;
  return {
    actorOriginId: agent.id,
    ...unnamedName(writer, agentName),
    attribution: {
      actorKind: "agent",
      onBehalfOf: agent.onBehalfOf,
      depth: agent.depth,
      ...(agent.runId === null ? {} : { agentRunId: agent.runId }),
    },
  };
}

// A collection write: the agent, or this device's local author under the
// workspace display name.
export function changeAuthor(writer: SocketWriter, displayName: string): ChangeAuthor {
  if (writer.actor !== "agent") return createLocalChangeAuthor(displayName);
  const { agent } = writer;
  return {
    kind: "agent",
    agentId: agent.id,
    onBehalfOf: agent.onBehalfOf,
    depth: agent.depth,
    ...(agent.runId === null ? {} : { agentRunId: agent.runId }),
  };
}

// A chat write. A named agent's write carries its id; any other write carries
// the name it was sent with. What an agent reported rides only on its write.
export function chatWriter(
  writer: SocketWriter,
  agentName?: string,
  reported?: CliReportedAgent,
): PersonWriter {
  const { actor, agent } = writer;
  const agentId = actor === "agent" && agent.kind !== "unnamed" ? agent.id : null;
  return {
    via: "cli",
    actor,
    ...(agentId ? { agentId } : agentName ? { agentName } : {}),
    ...(actor === "agent" && agent.room ? { ownRoom: agent.room } : {}),
    ...(actor === "agent" && reported ? { reported } : {}),
  };
}

// A button press counts in the chain as the agent's own record write does.
export function pressActor(writer: SocketWriter): AutomationPressActor {
  return writer.actor === "agent"
    ? { kind: "agent", originId: writer.agent.id, depth: writer.agent.depth }
    : { kind: "human" };
}

// A dataset invocation: the agent, with its id only when you run it. Null
// for the person.
export function datasetAgent(writer: SocketWriter): LocalDatasetAgent | null {
  if (writer.actor !== "agent") return null;
  const { kind, id, depth } = writer.agent;
  return kind === "connected" ? { depth, agentId: id } : { depth };
}

// Stopping or resuming live editing, or stopping sync: always the agent's,
// naming no run.
export function liveAuthor(writer: SocketWriter, agentName?: string): LiveChangeAuthor {
  const { agent } = writer;
  return {
    kind: "agent",
    agentId: agent.id,
    ...unnamedName(writer, agentName),
    onBehalfOf: agent.onBehalfOf,
    depth: agent.depth,
  };
}
