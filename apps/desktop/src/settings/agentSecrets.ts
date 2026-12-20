import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { secretHash } from "../cli/socketAdmission";
import type { Agent } from "./userSettings";

// Agents you run prove who they are with a secret dohc gives them. Each copy
// of an agent's config in Settings › Agents makes one, and this file beside the
// settings file keeps only their SHA-256s, by agent id. It keeps the last
// SECRETS_PER_AGENT, so configs copied into several workspaces keep working,
// and removing the agent drops them all. An older dohc never reads it.
// An agent with a thread proves itself with a secret dohc derives for this
// session instead, so it lasts until dohc quits.
export const SECRETS_PER_AGENT = 20;
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Hashes = z.record(z.string(), z.array(Hash).max(SECRETS_PER_AGENT));
type Hashes = Readonly<Record<string, readonly string[]>>;

export function createAgentSecrets(path: string) {
  const sessionKey = randomBytes(32);
  // The file as last read or written. Every change goes through `change`,
  // which writes nothing when `edit` returns the hashes unchanged.
  let cached: Promise<Hashes> | null = null;
  let saving: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<Hashes> => {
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
  const load = () =>
    (cached ??= read().catch((error: unknown) => {
      cached = null;
      throw error;
    }));
  const change = (edit: (hashes: Hashes) => Hashes) => {
    const save = saving.then(async () => {
      const current = await load();
      const next = edit(current);
      if (next === current) return;
      await atomicWriteFile(path, JSON.stringify(next, null, 2));
      cached = Promise.resolve(next);
    });
    saving = save.catch(() => {
      cached = null;
    });
    return save;
  };
  const of = (hashes: Hashes, agentId: string) =>
    Object.hasOwn(hashes, agentId) ? hashes[agentId]! : [];
  const threadSecret = (agentId: string) =>
    createHmac("sha256", sessionKey).update(agentId).digest("hex");
  return {
    threadSecret,
    /** A new secret for an agent you run. Past the limit, its oldest stops working. */
    async issue(agentId: string): Promise<string> {
      const secret = randomBytes(32).toString("hex");
      await change((hashes) =>
        Object.fromEntries([
          ...Object.entries(hashes),
          [agentId, [...of(hashes, agentId), secretHash(secret)].slice(-SECRETS_PER_AGENT)],
        ]),
      );
      return secret;
    },
    /** Drops the secrets of every agent not in `agentIds`. */
    async keepOnly(agentIds: ReadonlySet<string>): Promise<void> {
      await change((hashes) =>
        Object.keys(hashes).every((id) => agentIds.has(id))
          ? hashes
          : Object.fromEntries(Object.entries(hashes).filter(([id]) => agentIds.has(id))),
      );
    },
    /** The hashes an agent you run proves itself against; none when it has no secret. */
    async hashes(agent: Pick<Agent, "id" | "thread">): Promise<readonly string[]> {
      if (agent.thread) return [secretHash(threadSecret(agent.id))];
      return of(await load(), agent.id);
    },
  };
}
export type AgentSecrets = ReturnType<typeof createAgentSecrets>;
