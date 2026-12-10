import type { AppClient, AskAgentResult } from "dohc/app";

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

// The owner's agent, through dohc: dohc posts a job in a new chat with the agent, once; with no job, it checks there's
// an agent to run on, or opens Settings to add one. A host without it answers "unavailable".
const inChat = new Set<string>();
export async function askAgent(client: AppClient, text?: string): Promise<AskAgentResult> {
  if (text !== undefined && inChat.has(text)) return "sent";
  const answer = await (client.askAgent?.({ text }).catch(() => "unavailable" as const) ??
    "unavailable");
  if (answer === "sent" && text !== undefined) inChat.add(text);
  return answer;
}
