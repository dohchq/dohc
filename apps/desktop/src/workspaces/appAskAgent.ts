import {
  automationAgent,
  runnableAgents,
  type AgentWithLaunch,
  type DesktopUserSettings,
} from "../settings/userSettings";

export type AppAskAgentAnswer =
  | { kind: "ready" | "unavailable" }
  | { kind: "setup"; agentId?: string }
  | { kind: "sent"; channelId: string };

/**
 * An app's press, approved to message its owner's agent. When `preferredAgentId` names a
 * configured agent (such as the canvas Room's selected agent), it uses that agent if it can run
 * or opens setup for it if it is off. Otherwise it goes to the first agent dohc can run.
 * With none, the person sets one up: the page of one dohc could start but is off, or Add agent.
 * `send` posts into the owner's chat with the agent and returns that chat.
 */
export async function askAgentFromApp(
  settings: Pick<DesktopUserSettings, "agents">,
  text: string | undefined,
  send: (agent: AgentWithLaunch, text: string) => Promise<string>,
  preferredAgentId?: string,
): Promise<AppAskAgentAnswer> {
  const runnable = runnableAgents(settings);
  let agent: AgentWithLaunch | undefined;
  if (preferredAgentId !== undefined && Object.hasOwn(settings.agents, preferredAgentId)) {
    agent = runnable.find((candidate) => candidate.id === preferredAgentId);
    if (!agent) return { kind: "setup", agentId: preferredAgentId };
  } else {
    agent = runnable[0];
  }
  if (!agent) {
    const off = automationAgent(settings);
    return { kind: "setup", ...(off ? { agentId: off.id } : {}) };
  }
  if (text === undefined) return { kind: "ready" };
  return { kind: "sent", channelId: await send(agent, text) };
}
