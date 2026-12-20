import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { secretHash } from "../cli/socketAdmission";
import type { Agent } from "./userSettings";

// Agents you run prove who they are with a secret dohc gives them. Settings ›
// Agents shows it once, in the agent's config, and this file beside the
// settings file keeps only its SHA-256, by agent id. An older dohc never reads
// it. An agent with a thread gets its secret from this session's key instead:
// dohc puts it in each command it forwards there, and a restart replaces it.
// A person could later prove themselves the same way, with a secret dohc
// gives only to their own shell.
const Hashes = z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/));

export function createAgentSecrets(path: string) {
  const sessionKey = randomBytes(32);
  let saving: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<Record<string, string>> => {
    const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    });
    try {
      return Hashes.parse(JSON.parse(text));
    } catch {
      // A damaged file proves no agent. Each one is reconnected in Settings.
      return {};
    }
  };
  const threadSecret = (agentId: string) =>
    createHmac("sha256", sessionKey).update(agentId).digest("hex");
  return {
    threadSecret,
    /** A new secret for an agent you run. The one it had stops working. */
    async issue(agentId: string): Promise<string> {
      const secret = randomBytes(32).toString("hex");
      const save = saving.then(async () => {
        const hashes = await read();
        await atomicWriteFile(
          path,
          JSON.stringify({ ...hashes, [agentId]: secretHash(secret) }, null, 2),
        );
      });
      saving = save.catch(() => undefined);
      await save;
      return secret;
    },
    /** The hash an agent you run proves itself against, or null when it has no secret. */
    async hash(agent: Pick<Agent, "id" | "thread">): Promise<string | null> {
      if (agent.thread) return secretHash(threadSecret(agent.id));
      return (await read())[agent.id] ?? null;
    },
  };
}
export type AgentSecrets = ReturnType<typeof createAgentSecrets>;
