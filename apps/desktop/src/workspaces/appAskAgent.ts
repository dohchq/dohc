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
 * An app's press, approved to message its owner's agent. It goes to the first agent dohc can run.
 * With none, the person sets one up: the page of one dohc could start but is off, or Add agent.
 * `send` posts into the owner's chat with the agent and returns that chat.
 */
export async function askAgentFromApp(
  settings: Pick<DesktopUserSettings, "agents">,
  text: string | undefined,
  send: (agent: AgentWithLaunch, text: string) => Promise<string>,
): Promise<AppAskAgentAnswer> {
  const agent = runnableAgents(settings)[0];
  if (!agent) {
    const off = automationAgent(settings);
    return { kind: "setup", ...(off ? { agentId: off.id } : {}) };
  }
  if (text === undefined) return { kind: "ready" };
  return { kind: "sent", channelId: await send(agent, text) };
}
