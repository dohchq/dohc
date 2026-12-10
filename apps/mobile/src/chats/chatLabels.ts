import { agentCardWords } from "./agentCard";
import type { ChatKind } from "./types";

// The words for a chat's header, from the desktop's AgentBadge.tsx and reportedAgent.ts. The header shows no reported
// text: the claim is on the agent's card, with its "(as reported)".
export const chatWords = {
  unnamedAgent: agentCardWords.unnamed,
} as const;

/** A chat's shown name: "#" marks a group only, as on the desktop; a file's chat, a person or an agent goes by its name,
 * and an agent that gave no name is "Agent". */
export function chatTitle(kind: ChatKind, name: string): string {
  if (kind === "agent" && name.trim() === "") return chatWords.unnamedAgent;
  return kind === "group" ? `#${name}` : name;
}

/** An unread count as the desktop shows it: past 99 it says 99+. */
export function countText(count: number): string {
  return count > 99 ? "99+" : String(count);
}
