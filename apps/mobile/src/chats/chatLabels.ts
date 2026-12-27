import { agentCardWords } from "@dohc/interface-words/notices";
import type { ChatKind } from "./types";

/** A chat's shown name: "#" marks a group only, as on the desktop; a file's chat, a person or an agent goes by its name,
 * and an agent that gave no name is "Agent". */
export function chatTitle(kind: ChatKind, name: string): string {
  if (kind === "agent" && name.trim() === "") return agentCardWords.unnamed;
  return kind === "group" ? `#${name}` : name;
}

/** An unread count as the desktop shows it: past 99 it says 99+. */
export function countText(count: number): string {
  return count > 99 ? "99+" : String(count);
}
