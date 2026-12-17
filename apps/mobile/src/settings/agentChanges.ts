import { accountWords } from "@dohc/interface-words/account";
import {
  normalizeShareDiscussionDisplayName,
  SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT,
} from "@dohc/security-contract/share-discussion";
import type { AgentHue } from "@dohc/workspace-contracts/agent-hues";
import { handleForName, normalizeHandle } from "@dohc/workspace-contracts/chat-mentions";
import type {
  AgentChange,
  PersonalAgent,
  PersonalRoster,
  ReachEntry,
  ReachLevel,
  RosterWorkspace,
} from "../server/api";

// What the agent editor sends for one Save, worked out from the agent as the server last answered and the person's
// draft. The server checks each change again: the agent is this account's, a reach names only workspaces the account
// owns or joined, never Edit in a joined one, and it names the roster revision it was chosen from.

export type Reach = "none" | ReachLevel;

// The server's PERSONAL_AGENT_REACH_LIMIT. It refuses more.
export const REACH_LIMIT = 20;
export const OWNED_LEVELS: readonly Reach[] = ["none", "view", "comment", "edit"];
// A joined workspace takes no Collection change from an agent, so it offers no Edit.
export const JOINED_LEVELS: readonly Reach[] = ["none", "view", "comment"];

export interface AgentDraft {
  readonly name: string;
  readonly hue: AgentHue;
  /** The roster revision the choices were made against. */
  readonly revision: number;
  /** The levels chosen here, by workspace. An ended membership takes only "none", its Remove. */
  readonly choices: ReadonlyMap<string, Reach>;
}

export const startDraft = (agent: PersonalAgent, roster: PersonalRoster): AgentDraft => ({
  name: agent.name,
  hue: agent.hue,
  revision: roster.revision,
  choices: new Map(),
});

/** The draft with one level chosen. A choice made against an older roster drops the ones made before it. */
export const withLevel = (
  draft: AgentDraft,
  roster: PersonalRoster,
  workspaceId: string,
  level: Reach,
): AgentDraft => ({
  ...draft,
  revision: roster.revision,
  choices: new Map(draft.revision === roster.revision ? draft.choices : []).set(workspaceId, level),
});

/** The level a workspace's row shows: Edit in a joined workspace acts as Comment, as on the desktop. */
export function levelOf(agent: PersonalAgent, workspace: RosterWorkspace): Reach {
  const level = agent.reach.find((entry) => entry.workspaceId === workspace.workspaceId)?.level;
  if (!level) return "none";
  return workspace.role !== "owner" && level === "edit" ? "comment" : level;
}

/** The editor's view of a draft against the roster as it stands. */
export function agentForm(agent: PersonalAgent, roster: PersonalRoster, draft: AgentDraft) {
  // Choices from an older roster no longer say what the agent holds, so they drop.
  const choices = draft.revision === roster.revision ? draft.choices : new Map<string, Reach>();
  const listed = roster.workspaces.filter((workspace) => workspace.role !== "ended");
  // An ended membership the agent still reaches waits for its Remove; until then its entry stays as the agent holds it.
  const ended = roster.workspaces.filter(
    (workspace) =>
      workspace.role === "ended" &&
      agent.reach.some((entry) => entry.workspaceId === workspace.workspaceId),
  );
  const removed = new Set(
    ended.flatMap((workspace) =>
      choices.get(workspace.workspaceId) === "none" ? [workspace.workspaceId] : [],
    ),
  );
  const chosen = (workspace: RosterWorkspace): Reach =>
    choices.get(workspace.workspaceId) ?? levelOf(agent, workspace);
  const reachChanged =
    removed.size > 0 || listed.some((workspace) => chosen(workspace) !== levelOf(agent, workspace));
  const name = nameFor(draft.name, agent, roster);
  return {
    owned: listed.filter((workspace) => workspace.role === "owner"),
    joined: listed.filter((workspace) => workspace.role !== "owner"),
    ended: ended.filter((workspace) => !removed.has(workspace.workspaceId)),
    listedCount: listed.length,
    chosen,
    dirty: !("name" in name) || name.name !== agent.name || draft.hue !== agent.hue || reachChanged,
    /** The changes one Save sends, in order, or why it can't. */
    save(): { readonly problem: string } | { readonly changes: readonly AgentChange[] } {
      // Choices the agent now holds, such as after a Save whose reach went through and whose rename didn't, aren't lost.
      const lost = [...draft.choices].some(([workspaceId, level]) => {
        const workspace = roster.workspaces.find((entry) => entry.workspaceId === workspaceId);
        return level !== (workspace ? levelOf(agent, workspace) : "none");
      });
      if (draft.revision !== roster.revision && lost)
        return { problem: accountWords.agentReachChanged(agent.name) };
      if ("problem" in name) return name;
      const changes: AgentChange[] = [];
      // Reach goes first, while the roster is at the revision it was chosen from: a rename moves it on.
      if (reachChanged) {
        const shown = new Set(listed.map((workspace) => workspace.workspaceId));
        const reach: ReachEntry[] = [
          ...listed.flatMap((workspace) => {
            const level = chosen(workspace);
            return level === "none" ? [] : [{ workspaceId: workspace.workspaceId, level }];
          }),
          // The rest, such as a workspace the roster no longer lists, stay exactly as held, which the server keeps.
          ...agent.reach.filter(
            (entry) => !shown.has(entry.workspaceId) && !removed.has(entry.workspaceId),
          ),
        ];
        if (reach.length > REACH_LIMIT)
          return { problem: accountWords.agentReachLimit(REACH_LIMIT) };
        changes.push({ kind: "reach", reach, revision: roster.revision });
      }
      if (name.name !== agent.name) changes.push({ kind: "name", name: name.name });
      if (draft.hue !== agent.hue) changes.push({ kind: "hue", hue: draft.hue });
      return { changes };
    },
  };
}

const nameKey = (name: string) => normalizeHandle(handleForName(name) || name);

/** The name the server keeps for this value, or why the agent can't take it. */
function nameFor(
  value: string,
  agent: PersonalAgent,
  roster: PersonalRoster,
): { readonly problem: string } | { readonly name: string } {
  const name = normalizeShareDiscussionDisplayName(value);
  if (!name.ok)
    return {
      problem:
        name.reason === "empty"
          ? accountWords.agentNameEmpty
          : accountWords.agentNameTooLong(SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT),
    };
  // The desktop also checks its own agents' names, which the phone doesn't know.
  const taken = roster.agents.some(
    (other) =>
      other.agentId !== agent.agentId &&
      other.status !== "removed" &&
      nameKey(other.name) === nameKey(name.value),
  );
  return taken ? { problem: accountWords.agentNameTaken } : { name: name.value };
}

/**
 * Reconciles a reloaded roster while keeping agents removed during this visit on screen so their
 * Restore action stays available until the person leaves the screen.
 */
export function mergeRosterPreservingRemoved(
  incoming: PersonalRoster,
  previous: PersonalRoster,
): PersonalRoster {
  const incomingIds = new Set(incoming.agents.map((agent) => agent.agentId));
  const keptRemoved = previous.agents.filter(
    (agent) => agent.status === "removed" && !incomingIds.has(agent.agentId),
  );
  if (keptRemoved.length === 0) return incoming;
  return { ...incoming, agents: [...incoming.agents, ...keptRemoved] };
}
