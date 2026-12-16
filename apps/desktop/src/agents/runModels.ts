import { mkdir, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { AgentModel, type ProfileTool } from "./agentToolCatalog";

// Past this many, the oldest picks go. A pick matters only until its message's run starts.
export const RUN_MODELS_KEPT = 500;

const Pick = z.object({
  workspaceId: z.string(),
  messageId: z.string(),
  agentId: z.string(),
  model: AgentModel,
});
type Pick = z.infer<typeof Pick>;

/**
 * The model a person picked for each message they sent an agent, kept only
 * on this computer and never in the chat. A run started by that message uses
 * it only for that chat's agent and the tool it used at send time.
 * Mentions, automations and sends with no pick use the agent's own settings.
 */
export interface RunModels {
  remember(
    workspaceId: string,
    messageId: string,
    model: AgentModel,
    agentId: string,
  ): Promise<void>;
  modelFor(
    workspaceId: string,
    messageId: string,
    agentId: string,
    tool: ProfileTool,
  ): Promise<string | undefined>;
}

export function createRunModels(path: () => string, kept = RUN_MODELS_KEPT): RunModels {
  let loaded: Promise<Pick[]> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  const picks = () =>
    (loaded ??= read(path()).catch((error: unknown) => {
      loaded = null;
      throw error;
    }));
  return {
    async remember(workspaceId, messageId, model, agentId) {
      const pick = Pick.parse({ workspaceId, messageId, agentId, model });
      const next = writes.then(async () => {
        const others = (await picks()).filter(
          (each) => each.workspaceId !== workspaceId || each.messageId !== messageId,
        );
        const changed = [...others, pick].slice(-kept);
        const destination = path();
        await mkdir(dirname(destination), { recursive: true });
        await atomicWriteFile(destination, JSON.stringify(changed));
        loaded = Promise.resolve(changed);
      });
      writes = next.catch(() => {
        loaded = null;
      });
      await next;
    },
    async modelFor(workspaceId, messageId, agentId, tool) {
      await writes;
      return (await picks()).find(
        (each) =>
          each.workspaceId === workspaceId &&
          each.messageId === messageId &&
          each.agentId === agentId &&
          each.model.tool === tool,
      )?.model.id;
    },
  };
}

async function read(path: string): Promise<Pick[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = z.array(Pick).safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {}
  await rename(path, `${path}.damaged`);
  return [];
}
