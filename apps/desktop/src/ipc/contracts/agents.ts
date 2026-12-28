import { AGENT_HUES } from "@dohc/workspace-contracts/agent-hues";
import { z } from "zod";
import { AgentId } from "../../settings/userSettings";
import type { OperationTable } from "../operationTable";
import { PERSONAL_AGENT_ID, RelayWorkspaceId } from "./fields";

// The agents you run that hold a chat wait on this computer now, by id.
export const AgentsListeningEvent = z.strictObject({ agentIds: z.array(z.string().min(1)) });
export type AgentsListeningEvent = z.infer<typeof AgentsListeningEvent>;
export const agentsListeningOperations = {
  readAgentsListening: {
    capabilityId: "agent.listening.read",
    scope: "device",
    channel: "desktop:read-agents-listening",
    payload: z.strictObject({}),
    result: AgentsListeningEvent,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// The personal agents of the server account this computer is signed in to,
// as main caches them from the relay. A removed agent is left out.
export const PERSONAL_AGENT_REACH_LIMIT = 20;
export const PersonalAgentLevel = z.enum(["view", "comment", "edit"]);
export type PersonalAgentLevel = z.infer<typeof PersonalAgentLevel>;
export const PersonalAgentReach = z.strictObject({
  workspaceId: RelayWorkspaceId,
  level: PersonalAgentLevel,
});
export type PersonalAgentReach = z.infer<typeof PersonalAgentReach>;
export const PersonalAgent = z.strictObject({
  agentId: z.string().regex(PERSONAL_AGENT_ID),
  name: z.string().min(1).max(256),
  hue: z.enum(AGENT_HUES),
  // What the agent's program says it is, and its version. dohc can't check either.
  reportedProduct: z.string().min(1).max(256).nullable(),
  reportedVersion: z.string().min(1).max(256).nullable(),
  status: z.enum(["active", "signed_out"]),
  createdAtMs: z.number().int().nonnegative(),
  // When it last signed in, or null when the relay has no record of it.
  signedInAtMs: z.number().int().nonnegative().nullable(),
  lastActionAtMs: z.number().int().nonnegative().nullable(),
  reach: z.array(PersonalAgentReach).max(PERSONAL_AGENT_REACH_LIMIT),
});
export type PersonalAgent = z.infer<typeof PersonalAgent>;
export const PersonalAgentRoster = z.strictObject({
  revision: z.number().int().nonnegative(),
  agents: z.array(PersonalAgent),
  // The workspaces a reach can name: those the account owns on the server,
  // then those it joined as a member or admin. Last come workspaces an agent
  // still reaches whose membership ended, which a reach can only drop.
  workspaces: z.array(
    z.strictObject({
      workspaceId: RelayWorkspaceId,
      name: z.string().min(1).max(1_024).nullable(),
      role: z.enum(["owner", "admin", "member", "ended"]),
    }),
  ),
});
export type PersonalAgentRoster = z.infer<typeof PersonalAgentRoster>;
export const PersonalAgentsAccount = z.strictObject({
  accountKey: z.string().min(1),
  host: z.string().min(1),
  // Where a personal agent link starts: `${agentLinkOrigin}/mcp/agent/w/<workspaceId>`.
  agentLinkOrigin: z.string().url(),
  // Null until the first read answers.
  roster: PersonalAgentRoster.nullable(),
  // Why the last read failed. The roster above stays as it was.
  failure: z.string().min(1).nullable(),
});
export type PersonalAgentsAccount = z.infer<typeof PersonalAgentsAccount>;
export const PersonalAgentsEvent = z.strictObject({ accounts: z.array(PersonalAgentsAccount) });
export type PersonalAgentsEvent = z.infer<typeof PersonalAgentsEvent>;
export const PersonalAgentChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("name"), name: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal("hue"), hue: z.enum(AGENT_HUES) }),
  z.strictObject({
    kind: z.literal("reach"),
    reach: z.array(PersonalAgentReach).max(PERSONAL_AGENT_REACH_LIMIT),
    // The roster revision the choice was made from. The relay refuses a stale one.
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("sign-out") }),
  z.strictObject({ kind: z.literal("remove") }),
  z.strictObject({ kind: z.literal("restore") }),
]);
export type PersonalAgentChange = z.infer<typeof PersonalAgentChange>;
export const PersonalAgentChangeResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), personalAgents: PersonalAgentsEvent }),
  z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type PersonalAgentChangeResult = z.infer<typeof PersonalAgentChangeResult>;
// A new secret for an agent you run, which its config carries. Main keeps
// only its hash, so the renderer shows it once. Its earlier ones keep working,
// up to the last 20 (settings/agentSecrets.ts).
export const agentSecretOperations = {
  issueAgentSecret: {
    capabilityId: "agent.secret.issue",
    scope: "device",
    channel: "desktop:issue-agent-secret",
    payload: z.strictObject({ agentId: AgentId }),
    result: z.strictObject({ secret: z.string().regex(/^[a-f0-9]{64}$/) }),
    guard: "trusted-sender",
  },
  // The agents you run with a secret. One without must be reconnected.
  readAgentSecrets: {
    capabilityId: "agent.secret.read",
    scope: "device",
    channel: "desktop:read-agent-secrets",
    payload: z.strictObject({}),
    result: z.strictObject({ agentIds: z.array(AgentId) }),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

export const personalAgentsOperations = {
  // `refresh` asks the relay first, as Settings › Agents does when it opens.
  readPersonalAgents: {
    capabilityId: "agent.personal.read",
    scope: "device",
    channel: "desktop:read-personal-agents",
    payload: z.strictObject({ refresh: z.boolean() }),
    result: PersonalAgentsEvent,
    guard: "trusted-sender",
  },
  changePersonalAgent: {
    capabilityId: "agent.personal.change",
    scope: "device",
    channel: "desktop:change-personal-agent",
    payload: z.strictObject({
      accountKey: z.string().min(1),
      agentId: z.string().regex(PERSONAL_AGENT_ID),
      change: PersonalAgentChange,
      // What the change does, in the words a failure names it by: "rename Sprout".
      what: z.string().min(1).max(2_000),
    }),
    result: PersonalAgentChangeResult,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;
