import { z } from "zod";
import { IncomingWebhooksState } from "./incomingWebhooks";
import type { OperationFamily } from "./operationDeclaration";
import { ScheduleHostResult } from "./relay";
import { WorkspaceSecretMetadataResult } from "./workspaceSecrets";

// The owner-setup reads, beside the writes in agentSetupWriteDeclarations.ts.
// Each can reach the owner's server. The socket's reader refuses a shared view
// and an automation-chained agent run, as the writes' handlers do.
const admission = { receivedShare: "owner", readOnlyWorkspace: "handler-decides" } as const;
const NOT_SHARED =
  "Only the owner's own agents set up the workspace. Shared profiles do not offer this read.";

export const AGENT_SETUP_DECLARATIONS = {
  automationHost: {
    access: "read",
    admission,
    capabilityId: "automation.host.read",
    input: z.object({}).strict(),
    result: ScheduleHostResult,
    ipc: { none: "Settings › Advanced › Schedules run on keeps its own row." },
    cli: {
      verb: "automationHost",
      command: ["automation", "host"],
      summary: "Read which computer, or the server, runs this workspace's automations.",
      operands: "",
      notes: ["Prints the generation that dohc automation use-server needs."],
      example: [],
    },
    mcp: {
      tool: "dohc_read_automation_host",
      levels: ["owner"],
      hints: "read-server",
      group: "automations-and-buttons",
      notShared: NOT_SHARED,
      description:
        "Read which of the owner's computers, or the dohc server, runs this workspace's automations and schedules. kind relay gives the generation that dohc_use_server_for_automations needs, the host's installId (server for the dohc server), and handoverFrom while a computer hands over.",
    },
  },
  webhookList: {
    access: "read",
    admission,
    capabilityId: "workspace.webhooks.list",
    input: z.object({}).strict(),
    result: IncomingWebhooksState,
    ipc: { none: "Settings › Secrets › Incoming webhooks keeps its own row." },
    cli: {
      verb: "webhookList",
      command: ["webhook", "list"],
      summary: "List this workspace's incoming webhooks and their recent deliveries.",
      operands: "",
      example: [],
    },
    mcp: {
      tool: "dohc_list_incoming_webhooks",
      levels: ["owner"],
      hints: "read-server",
      group: "automations-and-buttons",
      notShared: NOT_SHARED,
      description:
        "List this workspace's incoming webhooks: each one's name, Collection, paused state, and recent deliveries. Never returns their addresses. List before you retry a create whose result you don't know.",
    },
  },
  secretList: {
    access: "read",
    admission,
    capabilityId: "workspace.secrets.list",
    input: z.object({}).strict(),
    result: WorkspaceSecretMetadataResult,
    ipc: { none: "Settings › Secrets keeps its own row, which the window reads in full." },
    cli: {
      verb: "secretList",
      command: ["secret", "list"],
      summary: "List this workspace's secret names, usages, allowed hosts, and automation uses.",
      operands: "",
      example: [],
    },
    mcp: {
      tool: "dohc_list_workspace_secrets",
      levels: ["owner"],
      hints: "read-server",
      group: "automations-and-buttons",
      notShared:
        "Only the owner's own agents can inspect workspace secret metadata. Shared profiles do not offer this read.",
      description:
        "List read-only metadata for this workspace's sealed secrets: each secret's name, usage (http-header or http-url), allowed hosts, generation, and automation uses. Never returns secret values. Available only in workspaces you own.",
    },
  },
} as const satisfies OperationFamily;
