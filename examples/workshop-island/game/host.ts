import type { AppClient, AskAgentResult } from "dohc/app";
import { FLAGS, PALETTE_LETTERS } from "./world.ts";

// The Things table's ID, which dohc derives from dataset.json. dohc opens a table only by its ID.
const THINGS = "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c";

// What the island asks dohc's window to show: the Things table beside it, its History, or one record.
export function openThings(
  client: AppClient,
  input: { readonly history?: boolean; readonly record?: number },
): Promise<boolean> {
  return client.openCollection({ table: THINGS, ...input }).catch(() => false);
}

// A file from the island's own folder, beside it.
export function openOwnFile(client: AppClient, path: string): Promise<boolean> {
  return client.openFile?.({ path }).catch(() => false) ?? Promise.resolve(false);
}

// The job Tock passes on for a word the island doesn't know. The player approves the edit, so the agent names its flags.
export function teachWordRequest(word: string): string {
  return [
    `Teach Workshop Island the word "${word}".`,
    `In the island's folder, add "${word}" to "words" in world.json. README.md explains the format.`,
    `Its flags can be: ${FLAGS.join(", ")}.`,
    `Its "art" is either 16 rows of 16 characters from ${PALETTE_LETTERS}, with "." for clear, or a built-in sprite name, like the raft example at the top.`,
    "Then reply with one line listing the flags you chose, so I can review the change before I approve it.",
  ].join(" ");
}

// The owner's agent, through dohc: dohc posts a job in a new chat with the agent, once; with no job, it checks there's
// an agent to run on, or opens Settings to add one. A host without it answers "unavailable". Force asks again for a job
// already in a chat, when the player retries after the agent failed or the edit was rejected.
const inChat = new Set<string>();
export async function askAgent(
  client: AppClient,
  text?: string,
  { force = false }: { readonly force?: boolean } = {},
): Promise<AskAgentResult> {
  if (text !== undefined && !force && inChat.has(text)) return "sent";
  const answer = await (client.askAgent?.({ text }).catch(() => "unavailable" as const) ??
    "unavailable");
  if (answer === "sent" && text !== undefined) inChat.add(text);
  return answer;
}
