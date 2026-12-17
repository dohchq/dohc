import type { ChatWakeAgent } from "./chatWakeConsumer";

/**
 * The candidate's agent as this computer has it now.
 */
export async function currentChatWakeAgent(input: {
  agentId: string;
  agents(): Promise<readonly { id: string; name: string; enabled: boolean; launch?: unknown }[]>;
  repliesPaused(): boolean;
}): Promise<ChatWakeAgent | null> {
  const agent = (await input.agents()).find((each) => each.id === input.agentId);
  if (agent === undefined) return null;
  return {
    name: agent.name,
    enabled: agent.enabled,
    launch: agent.launch !== undefined,
    admitted: !input.repliesPaused(),
  };
}
