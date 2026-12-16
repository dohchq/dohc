import { z } from "zod";
import type { ProfileTool } from "./agentToolCatalog";

// A model a person picks for one message's run, as the tool's --model takes
// it. One argv word that can't read as a flag. The renderer reads this file, so it needs no Node.
export const AgentModelId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/u, "Enter a model ID, such as opus.");

export interface AgentModelPreset {
  id: string;
  label: string;
}

// The models the picker offers before a custom ID. Claude Code resolves its
// aliases to the current model. Codex's are the ones its own model list
// shows. OpenCode names a model by provider, so it takes custom IDs only.
export const AGENT_MODEL_PRESETS: Record<ProfileTool, readonly AgentModelPreset[]> = {
  claude: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  codex: [
    { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  ],
  opencode: [],
};

// Claude Code has no -m.
const modelFlag = (tool: ProfileTool) =>
  tool === "claude" ? /^(--model)(=|$)/u : /^(-m|--model)(=|$)/u;

const modelValue = (word?: string) => (word && !word.startsWith("-") ? word : null);

/** The model the agent's own flags in Settings pick, or null when its tool picks. The last one wins. */
export function ownModel(tool: ProfileTool, flags: readonly string[] = []): string | null {
  const pattern = modelFlag(tool);
  let found: string | null = null;
  for (let index = 0; index < flags.length; index += 1) {
    const match = pattern.exec(flags[index]!);
    if (!match) continue;
    found = modelValue(match[2] === "=" ? flags[index]!.slice(match[0].length) : flags[index + 1]);
  }
  return found;
}

/**
 * The person's own flags with `model` in place of any model they set. One
 * `--model=` word, so OpenCode, which refuses a repeated flag, still starts.
 */
export function withRunModel(tool: ProfileTool, flags: readonly string[], model: string): string[] {
  const pattern = modelFlag(tool);
  const kept: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const match = pattern.exec(flags[index]!);
    if (!match) kept.push(flags[index]!);
    else if (match[2] !== "=" && modelValue(flags[index + 1])) index += 1;
  }
  return [...kept, `--model=${AgentModelId.parse(model)}`];
}
