import { bridge } from "../bridge";

/**
 * Whether an agent asked something in a Room that nobody has answered. A person's
 * own open poll doesn't count. Read once when asked, so a Room out of sight says it too.
 */
export async function agentAsksInRoom(workspaceId: string, channelId: string): Promise<boolean> {
  const api = bridge();
  const lanes = await Promise.all(
    (["chat", "posts"] as const).map((lane) =>
      api.listChannelThreads({ workspaceId, channelId, lane }),
    ),
  );
  for (const { id: threadId, openDecisionCount } of lanes.flatMap(({ threads }) => threads)) {
    if (!openDecisionCount) continue;
    const [{ messages }, { decisions }] = await Promise.all([
      api.listChatMessages({ workspaceId, threadId }),
      api.listChatThreadDecisions({ workspaceId, threadId }),
    ]);
    const open = new Set(decisions.flatMap((d) => (d.state === "open" ? [d.messageId] : [])));
    if (messages.some((m) => m.authorKind === "agent" && !m.deletedAtMs && open.has(m.id)))
      return true;
  }
  return false;
}
