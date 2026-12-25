import { z } from "zod";
import type { OperationTable } from "./operationTable";

// The calls of actions that wait for a person's yes. Only a window can list or
// answer them: an agent that could would approve its own calls.

const workspace = { workspaceId: z.string().min(1).max(256) };

const ActionRequest = z
  .object({
    requestId: z.uuid(),
    /** The action's name and its Collection's, as the Collection shows them. */
    action: z.string(),
    collection: z.string(),
    /** Which action of which Collection it is, because the names above can repeat. */
    operation: z.string(),
    datasetPath: z.string(),
    /** The agent that asked, as it names itself. Null for the command line. */
    askedBy: z.string().nullable(),
    /** Exactly what the action would take, as formatted JSON. */
    input: z.string(),
    askedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ActionRequest = z.infer<typeof ActionRequest>;

const SettleActionRequestPayload = z
  .object({ ...workspace, requestId: z.uuid(), decision: z.enum(["run", "decline"]) })
  .strict();
export type SettleActionRequestPayload = z.infer<typeof SettleActionRequestPayload>;

/** Why the action refused to run after all, or null when it did what the person chose. */
const SettleActionRequestResult = z.object({ refused: z.string().nullable() }).strict();
export type SettleActionRequestResult = z.infer<typeof SettleActionRequestResult>;

const inWindow = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "dohc stopped this because the window changed workspaces. The action still waits for your answer.",
} as const;

export const actionRequestOperations = {
  listActionRequests: {
    ...inWindow,
    capabilityId: "dataset.action.requests.list",
    channel: "desktop:list-action-requests",
    reads: true,
    payload: z.object(workspace).strict(),
    result: z.object({ requests: z.array(ActionRequest) }).strict(),
  },
  settleActionRequest: {
    ...inWindow,
    capabilityId: "dataset.action.request.settle",
    channel: "desktop:settle-action-request",
    payload: SettleActionRequestPayload,
    result: SettleActionRequestResult,
  },
} satisfies OperationTable;
