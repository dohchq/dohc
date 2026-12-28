import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { z } from "zod";
import { AgentId } from "../../settings/userSettings";
import type { OperationTable } from "../operationTable";
import { OPAQUE_ID, PATH_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

// Local agent integration. An agent run is a LOCAL concept: a small record in
// this installation's file under .dohc/agent-runs. Starting a run sets the
// watcher's active-run slot, so the run's writes are attributed to the agent.
export const AgentRunPayload = WorkspaceIdPayload;
export type AgentRunPayload = z.infer<typeof AgentRunPayload>;

// A run a person starts in Settings for one agent they run. Main refuses an
// id that names no agent they run, and the run's writes carry this id.
export const StartAgentRunPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    agentId: AgentId,
  })
  .strict();
export type StartAgentRunPayload = z.infer<typeof StartAgentRunPayload>;

export const EndAgentRunPayload = z.object({
  workspaceId: WORKSPACE_ID,
  runId: OPAQUE_ID,
  status: z.enum(["complete", "failed"]).optional(),
});
export type EndAgentRunPayload = z.infer<typeof EndAgentRunPayload>;

const AgentRunRecordSchema = z.object({
  id: z.string().min(1),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  agentId: z.string(),
  onBehalfOf: z.string(),
  status: z.enum(["running", "complete", "failed", "interrupted"]),
});

export const StartAgentRunResult = AgentRunRecordSchema.extend({
  // Where a damaged run history was set aside so this run could start.
  damagedHistory: z.string().optional(),
});
export type StartAgentRunResult = z.infer<typeof StartAgentRunResult>;

export const AgentRunStatusResult = z.object({
  activeRun: AgentRunRecordSchema.nullable(),
  lastRun: AgentRunRecordSchema.nullable(),
});
export type AgentRunStatusResult = z.infer<typeof AgentRunStatusResult>;

// The copyable MCP config the user pastes into their AI tool. Main owns the
// real command/args (the renderer never invents a path or argv).
export const McpConfigResult = z.union([
  z.object({
    unavailable: z.literal(true),
    message: z.string(),
  }),
  z.object({
    command: z.string(),
    args: z.array(z.string()),
    workspacePath: z.string(),
    home: z.string(),
  }),
]);
export type McpConfigResult = z.infer<typeof McpConfigResult>;

const PrivateAskSource = z.strictObject({
  workspaceId: WORKSPACE_ID,
  canvasFolder: CanvasFolder,
  origin: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("message"), threadId: OPAQUE_ID, messageId: OPAQUE_ID }),
    z.strictObject({ kind: z.literal("history"), momentIds: z.array(OPAQUE_ID).min(1) }),
  ]),
});
export type PrivateAskSource = z.infer<typeof PrivateAskSource>;
const PrivateAskDraft = z.strictObject({
  writableRoomShareId: OPAQUE_ID.optional(),
  draftKey: z.string().min(1),
  preview: z.string(),
  evidence: z.string(),
  work: z.array(
    z.strictObject({ name: z.string(), kind: z.enum(["page", "list"]), canEdit: z.boolean() }),
  ),
  canEdit: z.boolean(),
  revision: z.string(),
  agents: z.array(
    z.strictObject({ id: z.string(), name: z.string(), reason: z.string().optional() }),
  ),
});
export type PrivateAskDraft = z.infer<typeof PrivateAskDraft>;
const privateAskGuard = {
  guard: "active-workspace",
  scope: "workspace",
  inactiveMessage: "The private request stopped because this window changed workspaces.",
} as const;
export const privateAskOperations = {
  preparePrivateAsk: {
    ...privateAskGuard,
    capabilityId: "agent.ask.prepare",
    channel: "desktop:prepare-private-ask",
    reads: true,
    payload: PrivateAskSource,
    result: PrivateAskDraft,
  },
  askPrivately: {
    ...privateAskGuard,
    capabilityId: "agent.ask.send",
    channel: "desktop:ask-privately",
    payload: PrivateAskSource.extend({
      revision: z.string().min(1),
      requestId: z.uuid(),
      agentId: OPAQUE_ID,
      allowEdits: z.boolean(),
      question: z.string().trim().min(1, "Enter a question for your agent."),
    }),
    result: z.strictObject({ answer: z.string().min(1) }),
  },
  stopPrivateAsk: {
    ...privateAskGuard,
    capabilityId: "agent.ask.stop",
    channel: "desktop:stop-private-ask",
    payload: z.strictObject({ workspaceId: WORKSPACE_ID, requestId: z.uuid() }),
  },
} as const satisfies OperationTable;

export const RunnerSelfTestPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    agentId: AgentId,
  })
  .strict();
export type RunnerSelfTestPayload = z.infer<typeof RunnerSelfTestPayload>;

export const StopAgentRunPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    runId: OPAQUE_ID,
  })
  .strict();
export type StopAgentRunPayload = z.infer<typeof StopAgentRunPayload>;

export const ResumeThreadDispatchPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    threadId: OPAQUE_ID,
  })
  .strict();
export type ResumeThreadDispatchPayload = z.infer<typeof ResumeThreadDispatchPayload>;

// The most earlier posts of an agent's chat one dispatch read covers.
export const CHAT_DISPATCH_POST_THREADS_MAX = 1_000;
export const ChatDispatchStateForThreadPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    // The conversation. An agent's chat with only earlier posts has none.
    threadId: OPAQUE_ID.nullable(),
    // An agent's chat's earlier posts, where a reply can wait for the agent too.
    postThreadIds: z.array(OPAQUE_ID).max(CHAT_DISPATCH_POST_THREADS_MAX).optional(),
    // The conversation's other threads, when two devices started it before
    // they synced. A run there is the conversation's too.
    laneThreadIds: z.array(OPAQUE_ID).max(CHAT_DISPATCH_POST_THREADS_MAX).optional(),
  })
  .strict();
export type ChatDispatchStateForThreadPayload = z.infer<typeof ChatDispatchStateForThreadPayload>;

// A run that ended without the agent's reply, for the line under its
// message. Its notice says the same words.
export const ChatDispatchFailedRun = z
  .object({
    runId: OPAQUE_ID,
    triggerMessageId: OPAQUE_ID,
    // "Nova didn't reply. Its run ended with an error."
    words: z.string().min(1).max(1_000),
    // When Try again can't run the request, what the person can do instead,
    // on its own line. Its toast and Notices row end with the same sentence.
    nextStep: z
      .discriminatedUnion("kind", [
        // An agent that is set up and on, asked again in a message. The chat
        // words it: "Message Nova to ask again." in the agent's own chat, where
        // any message asks it; elsewhere "Mention @Nova to ask again.", with the
        // handle the composer inserts, or "Message 🦊 in its own chat to ask
        // again." for a name with no handle.
        z
          .object({
            kind: z.literal("message"),
            agentId: AgentId,
            name: z.string().min(1).max(1_000),
            handle: z.string().min(1).max(200).optional(),
          })
          .strict(),
        // For an agent the @ menu can't offer, a step in Settings: "Add an agent
        // in Settings to ask again." when it's gone, and "Turn Nova on in
        // Settings to ask again." when it's an agent dohc starts that's off.
        z.object({ kind: z.literal("add-agent") }).strict(),
        z.object({ kind: z.literal("turn-on"), name: z.string().min(1).max(1_000) }).strict(),
      ])
      .optional(),
    retryable: z.boolean(),
  })
  .strict();
export type ChatDispatchFailedRun = z.infer<typeof ChatDispatchFailedRun>;
export type ChatDispatchNextStep = NonNullable<ChatDispatchFailedRun["nextStep"]>;

export function nextStepSettingsAction(
  step: Exclude<ChatDispatchNextStep, { kind: "message" }>,
): string {
  return step.kind === "add-agent" ? "Add an agent" : `Turn ${step.name} on`;
}

// A failed run's next step as one sentence, for the line under its message,
// its toast and its Notices row. `chatAgentId` is the agent whose own chat
// the run answered in, if any.
export function nextStepWords(step: ChatDispatchNextStep, chatAgentId: string | undefined): string {
  if (step.kind !== "message") return `${nextStepSettingsAction(step)} in Settings to ask again.`;
  return step.agentId === chatAgentId
    ? `Message ${step.name} to ask again.`
    : step.handle
      ? `Mention @${step.handle} to ask again.`
      : `Message ${step.name} in its own chat to ask again.`;
}

export const ChatDispatchStateForThreadResult = z
  .object({
    liveRunId: OPAQUE_ID.nullable(),
    // The message the live run answers, so its working line sits under it.
    liveTriggerMessageId: OPAQUE_ID.nullable(),
    liveStartedAtMs: z.number().int().nonnegative().optional(),
    // The agent at work in the live run, so a group's chat can name it.
    liveAgent: z
      .object({ agentId: AgentId, name: z.string().min(1).max(1_000) })
      .strict()
      .optional(),
    pendingCount: z.number().int().nonnegative(),
    postPending: z.boolean().optional(),
    paused: z.boolean(),
    pausedOtherThreadIds: z
      .array(OPAQUE_ID)
      .min(1)
      .max(CHAT_DISPATCH_POST_THREADS_MAX * 2)
      .optional(),
    // The messages here and in the earlier posts asked for that wait for the
    // agent at work, here or in another chat, to end its run, so a line under
    // each says it will reply.
    waiting: z
      .object({
        agentId: AgentId,
        name: z.string().min(1).max(1_000),
        triggerMessageIds: z.array(OPAQUE_ID).min(1),
        roomFolder: PATH_STRING.optional(),
      })
      .strict()
      .optional(),
    // The conversation's run that didn't reply, while it is the one to show.
    failedRun: ChatDispatchFailedRun.optional(),
  })
  .strict();
export type ChatDispatchStateForThreadResult = z.infer<typeof ChatDispatchStateForThreadResult>;

export const RunnerSelfTestResult = z
  .object({
    ok: z.boolean(),
    detail: z.string().min(1).max(2_000),
    // The run's log, when the check started a runner.
    logPath: z.string().min(1).max(4_096).optional(),
    // The runner replied, but not as the check's run, so the check can't pass.
    unconfirmed: z.literal(true).optional(),
    // Another agent or check held the workspace, so the check didn't start.
    busy: z.literal(true).optional(),
  })
  .strict();
export type RunnerSelfTestResult = z.infer<typeof RunnerSelfTestResult>;
