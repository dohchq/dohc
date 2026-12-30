import { z } from "zod";
import { PROFILE_TOOLS, ToolSessionId } from "../../agents/agentToolCatalog";
import { AgentId, AgentThread } from "../../settings/userSettings";
import { AGENT_QUESTION_LIMITS as limits } from "../agentQuestionLimits";
import type { OperationTable } from "../operationTable";

// What dohc may do in T3 Code, in T3 Code's words for a thread's mode. dohc
// can message a thread that runs with this mode or less.
export const T3CodeAccess = z.enum([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type T3CodeAccess = z.infer<typeof T3CodeAccess>;
// dohc's sign-in to T3 Code on this computer.
export const T3CodeConnectionState = z.strictObject({
  available: z.boolean().optional(),
  // False when this computer cannot encrypt the sign-in, so dohc does not connect.
  canKeep: z.boolean(),
  // When the sign-in runs out, or null when dohc has none.
  signedInUntilMs: z.number().nullable(),
  // What the person allowed in dohc: the mode of the threads dohc can message.
  // Null when dohc has no sign-in, or the person chose on T3 Code's own page.
  access: T3CodeAccess.nullable(),
  // True when dohc can make its own sign-in code here, so one click in dohc
  // allows it. False when the person must allow dohc on T3 Code's page.
  canAllowHere: z.boolean(),
});
export type T3CodeConnectionState = z.infer<typeof T3CodeConnectionState>;
export const T3CodeProjectList = z.strictObject({
  projects: z.array(z.strictObject({ id: z.string(), title: z.string() })),
});
export type T3CodeProjectList = z.infer<typeof T3CodeProjectList>;
export const T3CodeModelList = z.strictObject({
  providers: z.array(
    z.strictObject({
      instanceId: z.string(),
      name: z.string(),
      models: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          effort: z.strictObject({ id: z.string(), values: z.array(z.string()) }).optional(),
        }),
      ),
    }),
  ),
});
export type T3CodeModelList = z.infer<typeof T3CodeModelList>;
export const T3CodeModelChoice = z.strictObject({
  instanceId: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
});
export type T3CodeModelChoice = z.infer<typeof T3CodeModelChoice>;
export const T3CodeThreadPage = z.strictObject({
  threads: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      // T3 Code's word for the thread's newest run, such as "running".
      status: z.string().nullable(),
      updatedAt: z.string(),
    }),
  ),
  nextCursor: z.number().nullable(),
});
export type T3CodeThreadPage = z.infer<typeof T3CodeThreadPage>;
export const AgentToolThreadTool = z.enum(PROFILE_TOOLS);
export const AgentToolThreadEntry = z.strictObject({
  id: ToolSessionId,
  title: z.string(),
  updatedAt: z.string(),
});
export type AgentToolThreadEntry = z.infer<typeof AgentToolThreadEntry>;
const QuestionRequestId = z.string().min(1).max(limits.requestIdChars);
const QuestionAnswerResult = z.strictObject({
  status: z.enum(["answered", "already-answered", "closed"]),
});

// What an agent thread is doing with the last message dohc forwarded to it
// from one chat thread, for the line at the foot of that chat.
export const AgentThreadLine = z.strictObject({
  agentId: z.string().min(1),
  chatThreadId: z.string().min(1),
  // in-line: the tool took the message and other work is ahead of it.
  // waiting-in-tool: something waits on the person there, such as the thread's own question or an approval.
  // silent: its work ended, dohc reminded it once, and it posted nothing.
  state: z.enum(["in-line", "working", "waiting-in-tool", "silent"]),
  // When this state began.
  sinceMs: z.number(),
  // When the message went to the thread. A chat that shows several chat
  // threads shows the line of the newest.
  forwardedAtMs: z.number(),
  // The tool's id for the question the thread waits on, when it waits on a
  // question. The question itself travels only when the person asks to answer it.
  questionId: QuestionRequestId.nullable(),
  // The thread waits on its person: this message's own work, or the work it is in line behind.
  threadWaiting: z.boolean(),
  // Present while dohc's status reads of the tool keep failing: when one last answered.
  uncheckedSinceMs: z.number().int().nonnegative().optional(),
});
export type AgentThreadLine = z.infer<typeof AgentThreadLine>;
// A question an agent asks the person in its tool's own question box.
export const AgentThreadQuestion = z.strictObject({
  // Some tools name a question by its own words.
  id: z.string().min(1).max(limits.questionChars),
  header: z.string(),
  question: z.string(),
  // What an answer carries for an option is its value.
  options: z.array(
    z.strictObject({ label: z.string(), description: z.string(), value: z.string() }),
  ),
  multiSelect: z.boolean(),
  // The person may write an answer of their own.
  allowCustomAnswer: z.boolean(),
  required: z.boolean(),
});
export type AgentThreadQuestion = z.infer<typeof AgentThreadQuestion>;
export const AgentThreadQuestionBox = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("open"),
    requestId: QuestionRequestId,
    questions: z.array(AgentThreadQuestion),
  }),
  // Someone answered it first, in the tool or here.
  z.strictObject({ status: z.literal("already-answered") }),
  // It no longer waits for an answer.
  z.strictObject({ status: z.literal("closed") }),
]);
export type AgentThreadQuestionBox = z.infer<typeof AgentThreadQuestionBox>;
// Answers by question id: the person's own text, or the values of the options they picked.
export const AgentThreadAnswers = z
  .record(
    AgentThreadQuestion.shape.id,
    // Every option of the largest question dohc shows, and the person's own text.
    z.union([
      z.string().max(limits.answerChars),
      z.array(z.string().max(limits.entryChars)).max(limits.options + 1),
    ]),
  )
  .refine((answers) => Object.keys(answers).length <= limits.questions);
export type AgentThreadAnswers = z.infer<typeof AgentThreadAnswers>;
const AgentThreadQuestionTarget = {
  workspaceId: z.string().min(1),
  agentId: AgentId,
  requestId: QuestionRequestId,
};
export const AgentThreadLinesEvent = z.strictObject({
  workspaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  lines: z.array(AgentThreadLine).max(2_000),
});
export type AgentThreadLinesEvent = z.infer<typeof AgentThreadLinesEvent>;
const CanvasThreadScope = {
  workspaceId: z.string().min(1),
  canvasId: z.uuid(),
};
const CanvasThreadBounds = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export const CanvasThreadLink = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  bounds: CanvasThreadBounds,
});
export type CanvasThreadLink = z.infer<typeof CanvasThreadLink>;
const CanvasThreadTarget = {
  ...CanvasThreadScope,
  linkId: z.uuid(),
  childId: AgentThread.shape.id.optional(),
};
export const CanvasThreadView = z.strictObject({
  earlierMessages: z.boolean(),
  title: z.string(),
  model: z.string(),
  status: z.string(),
  readOnly: z.boolean(),
  questionId: z.string().nullable(),
  waiting: z.boolean(),
  messages: z.array(
    z.strictObject({
      id: z.string(),
      author: z.enum(["user", "agent"]),
      text: z.string(),
      truncated: z.boolean(),
    }),
  ),
  children: z.array(
    z.strictObject({ id: z.string(), title: z.string(), status: z.string(), waiting: z.boolean() }),
  ),
  more: z.boolean(),
  // When each recent run of the main thread, and of the child shown, did what it was asked.
  finishedAtMs: z.strictObject({ main: z.array(z.number()), child: z.array(z.number()) }),
});
export type CanvasThreadView = z.infer<typeof CanvasThreadView>;
// What agents do in a linked thread, and in the subagents under it.
export const CanvasThreadWork = z.strictObject({
  linkId: z.uuid(),
  canvasId: z.uuid(),
  working: z.boolean(),
  // One of them waits on the person, for an answer or an approval.
  waiting: z.literal(true).optional(),
  runIds: z.array(z.string()),
  // The newest run seen to end since dohc began to look.
  lastRun: z
    .strictObject({ id: z.string(), finished: z.boolean(), endedAtMs: z.number() })
    .optional(),
});
export type CanvasThreadWork = z.infer<typeof CanvasThreadWork>;
// One thing in T3 Code that waits on this computer's person, with where to answer it.
// The question itself travels only when the person asks to see it.
export const WaitingAgentQuestion = z.strictObject({
  // The same for as long as this wait lasts, also after a restart. Another wait gets another.
  id: z.string().min(1),
  source: z.discriminatedUnion("from", [
    // A thread linked to a canvas, settled or not. A thread linked to several is given once.
    z.strictObject({
      from: z.literal("widget"),
      canvasId: z.uuid(),
      linkId: z.uuid(),
      // The child thread that asks, when it is one the widget can show.
      childId: AgentThread.shape.id.optional(),
    }),
    // An agent dohc forwards a Room's messages to.
    z.strictObject({
      from: z.literal("room"),
      chatThreadId: z.string().min(1),
      // For locating the Room on a canvas when the local chat thread has a channel.
      channelId: z.string().min(1).optional(),
      agentId: z.string().min(1),
    }),
  ]),
  // The thread's title, or the Room agent's name.
  title: z.string(),
  // Null when it can only be handled in T3 Code, such as an approval or a private prompt.
  requestId: QuestionRequestId.nullable(),
  // When dohc first saw it wait.
  sinceMs: z.number().int().nonnegative(),
});
export type WaitingAgentQuestion = z.infer<typeof WaitingAgentQuestion>;
// Everything in T3 Code that waits on the person in one home, longest wait first.
export const WaitingAgentQuestions = z.strictObject({
  workspaceId: z.string().min(1),
  // A later answer has a higher number, whether it was read or sent.
  revision: z.number().int().nonnegative(),
  waiting: z.array(WaitingAgentQuestion),
  // False while dohc has not heard from T3 Code about every thread, so more may wait than is listed.
  complete: z.boolean(),
});
export type WaitingAgentQuestions = z.infer<typeof WaitingAgentQuestions>;
const canvasThreadGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage: "Open this home to use its agent threads.",
} as const;
export const canvasThreadOperations = {
  listCanvasThreads: {
    capabilityId: "agent.thread.canvas.read",
    ...canvasThreadGuard,
    channel: "desktop:list-canvas-threads",
    payload: z.strictObject(CanvasThreadScope),
    // null means this account cannot use private threads here. An owner with none gets [].
    result: z.array(CanvasThreadLink).nullable(),
  },
  readCanvasThreadWork: {
    capabilityId: "agent.thread.canvas.read",
    ...canvasThreadGuard,
    channel: "desktop:read-canvas-thread-work",
    // `fresh` shares no answer that another read got just before.
    payload: z.strictObject({ workspaceId: z.string().min(1), fresh: z.boolean().optional() }),
    // Every thread linked to a canvas of this home.
    result: z.array(CanvasThreadWork),
  },
  linkCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    ...canvasThreadGuard,
    channel: "desktop:link-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadScope,
      source: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("existing"), threadId: AgentThread.shape.id }),
        z.strictObject({ kind: z.literal("undo"), linkId: z.uuid() }),
        z.strictObject({
          kind: z.literal("new"),
          title: z.string().trim().min(1).max(200),
          projectId: z.string().min(1),
          model: T3CodeModelChoice.optional(),
          requestId: z.uuid(),
          message: z.string().trim().min(1),
          effort: z
            .strictObject({
              id: z.enum(["effort", "reasoningEffort", "reasoning_effort", "thought_level"]),
              value: z.string().min(1).max(64),
            })
            .optional(),
        }),
      ]),
      bounds: CanvasThreadBounds,
    }),
    result: CanvasThreadLink,
  },
  moveCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    ...canvasThreadGuard,
    channel: "desktop:move-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadScope,
      linkId: z.uuid(),
      bounds: CanvasThreadBounds,
      // With this, the thread moves only while it is still here where that move left it.
      from: CanvasThreadBounds.optional(),
    }),
    // False when `from` no longer holds.
    result: z.boolean(),
  },
  unlinkCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    ...canvasThreadGuard,
    channel: "desktop:unlink-canvas-thread",
    // Null when `from` no longer holds.
    result: z.strictObject({ undoUntil: z.number() }).nullable(),
    payload: z.strictObject({
      ...CanvasThreadScope,
      linkId: z.uuid(),
      // With this, the thread goes only while it still lies here.
      from: CanvasThreadBounds.optional(),
    }),
  },
  readCanvasThread: {
    capabilityId: "agent.thread.canvas.read",
    ...canvasThreadGuard,
    channel: "desktop:read-canvas-thread",
    payload: z.strictObject(CanvasThreadTarget),
    result: z.union([CanvasThreadView, z.strictObject({ accessProblem: z.string() })]),
  },
  sendCanvasThread: {
    capabilityId: "agent.thread.canvas.send",
    ...canvasThreadGuard,
    channel: "desktop:send-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      message: z.string().trim().min(1),
      requestId: z.uuid(),
    }),
  },
  openCanvasThread: {
    capabilityId: "agent.thread.canvas.open",
    ...canvasThreadGuard,
    channel: "desktop:open-canvas-thread",
    payload: z.strictObject(CanvasThreadTarget),
  },
  readCanvasThreadQuestion: {
    capabilityId: "agent.thread.canvas.read",
    ...canvasThreadGuard,
    channel: "desktop:read-canvas-thread-question",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      requestId: QuestionRequestId,
    }),
    result: AgentThreadQuestionBox,
  },
  answerCanvasThreadQuestion: {
    capabilityId: "agent.thread.canvas.send",
    ...canvasThreadGuard,
    channel: "desktop:answer-canvas-thread-question",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      requestId: QuestionRequestId,
      answers: AgentThreadAnswers,
    }),
    result: QuestionAnswerResult,
  },
} as const;
export const agentThreadOperations = {
  ...canvasThreadOperations,
  readAgentThreadLines: {
    capabilityId: "agent.thread.lines.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread-lines",
    payload: z.strictObject({ workspaceId: z.string().min(1) }),
    result: AgentThreadLinesEvent,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to see what its agents' threads are doing.",
  },
  readWaitingAgentQuestions: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:read-waiting-agent-questions",
    payload: z.strictObject({ workspaceId: z.string().min(1) }),
    // A received share or a joined workspace has none, and is complete.
    result: WaitingAgentQuestions,
    guard: "active-workspace",
    inactiveMessage: "Open this home to see which agents wait for you.",
  },
  readT3CodeConnection: {
    capabilityId: "agent.thread.t3code.read",
    scope: "device",
    channel: "desktop:read-t3-code-connection",
    payload: z.strictObject({}),
    result: T3CodeConnectionState,
    guard: "trusted-sender",
  },
  // Gets dohc its sign-in to T3 Code. With an access, the person said yes in
  // dohc: main makes dohc's own sign-in code and approves with it, for that
  // access and no more. With null, main opens T3 Code's own page, where the
  // person allows dohc. Settles when the sign-in is kept, when the wait is
  // cancelled, or when time runs out.
  allowDohcInT3Code: {
    capabilityId: "agent.thread.t3code.allow",
    scope: "device",
    channel: "desktop:allow-dohc-in-t3-code",
    payload: z.strictObject({ access: T3CodeAccess.nullable() }),
    result: T3CodeConnectionState,
    guard: "trusted-sender",
  },
  cancelAllowDohcInT3Code: {
    capabilityId: "agent.thread.t3code.allow",
    scope: "device",
    channel: "desktop:cancel-allow-dohc-in-t3-code",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  listT3CodeProjects: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-projects",
    payload: z.strictObject({}),
    result: T3CodeProjectList,
    guard: "trusted-sender",
  },
  listT3CodeModels: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-models",
    payload: z.strictObject({}),
    result: T3CodeModelList,
    guard: "trusted-sender",
  },
  listT3CodeThreads: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-threads",
    payload: z.strictObject({
      projectId: z.string().min(1).max(512),
      titleContains: z.string().max(200).optional(),
      cursor: z.number().int().nonnegative().optional(),
    }),
    result: T3CodeThreadPage,
    guard: "trusted-sender",
  },
  startT3CodeThread: {
    capabilityId: "agent.thread.t3code.start",
    scope: "device",
    channel: "desktop:start-t3-code-thread",
    payload: z.strictObject({
      projectId: z.string().min(1).max(512),
      title: z.string().trim().min(1).max(200),
      requestId: z.string().min(1).max(128),
      model: T3CodeModelChoice.optional(),
    }),
    result: z.strictObject({ threadId: AgentThread.shape.id }),
    guard: "trusted-sender",
  },
  // Opens the agent's thread in its tool's own window. Main builds the link
  // from the agent's saved thread, so a window names an agent and never a link.
  openAgentThread: {
    capabilityId: "agent.thread.open",
    scope: "workspace",
    channel: "desktop:open-agent-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not opened because this window changed workspaces.",
  },
  // Reads the thread an agent is connected to, for the agent's page. The
  // agent may be off. Main finds the thread from the agent's saved settings.
  readAgentThread: {
    capabilityId: "agent.thread.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    // Each answer names the thread the agent is saved with, which it is
    // about. A window shows a save before it lands, so it checks that against
    // the thread it shows, for a title and for a failure alike.
    result: z.union([
      z.strictObject({
        threadId: AgentThread.shape.id,
        title: z.string(),
        // The thread was archived or settled in its tool.
        closed: z.boolean(),
      }),
      // The tool could not be asked about that thread, or no longer has it.
      z.strictObject({ threadId: AgentThread.shape.id, problem: z.string().min(1) }),
    ]),
    guard: "active-workspace",
    inactiveMessage: "The thread was not read because this window changed workspaces.",
  },
  // Readies another thread for an agent that already has one, before the
  // agent is saved with it: tells the thread what dohc will send it.
  changeAgentThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:change-agent-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      threadId: AgentThread.shape.id,
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not changed because this window changed workspaces.",
    // Main saves the agent with the thread once the thread is ready.
  },
  // Reads the question the agent's thread waits on. Main finds the thread from
  // the agent's saved settings, and keeps no copy of the question.
  readAgentThreadQuestion: {
    capabilityId: "agent.thread.question.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread-question",
    payload: z.strictObject(AgentThreadQuestionTarget),
    result: AgentThreadQuestionBox,
    guard: "active-workspace",
    inactiveMessage: "The question was not read because this window changed workspaces.",
  },
  // Sends the person's answer to the agent's thread. The tool takes the first
  // answer, so one that comes second is told so.
  answerAgentThreadQuestion: {
    capabilityId: "agent.thread.question.answer",
    scope: "workspace",
    channel: "desktop:answer-agent-thread-question",
    payload: z.strictObject({ ...AgentThreadQuestionTarget, answers: AgentThreadAnswers }),
    result: QuestionAnswerResult,
    guard: "active-workspace",
    inactiveMessage: "The answer was not sent because this window changed workspaces.",
  },
  // Readies a thread to serve this workspace as an agent, before the agent is
  // saved as on: sets aside what the agent has unread, then tells the thread
  // what dohc will send it.
  readyAgentThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:ready-agent-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      name: z.string().min(1).max(200),
      threadId: AgentThread.shape.id,
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not connected because this window changed workspaces.",
  },
  // Turns this workspace on or off for an agent's thread, and saves the agent
  // with the change. On: sets aside what the agent has unread here, tells the
  // thread, then saves. Main finds the thread from the agent, so a window
  // cannot name one, and makes the change from the settings as they are then,
  // so two windows cannot write over each other.
  setAgentThreadWorkspace: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:set-agent-thread-workspace",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      on: z.boolean(),
    }),
    guard: "active-workspace",
    inactiveMessage: "Nothing was changed because this window changed workspaces.",
  },
  // The conversations a person started in Claude Code, Codex, or OpenCode in this
  // workspace's folder, newest first. Main reads the folder from the workspace.
  listAgentToolThreads: {
    capabilityId: "agent.thread.tool.list",
    scope: "workspace",
    channel: "desktop:list-agent-tool-threads",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      tool: AgentToolThreadTool,
      titleContains: z.string().max(200).optional(),
    }),
    result: z.strictObject({
      threads: z.array(AgentToolThreadEntry),
      limit: z.number().int().positive().nullable(),
    }),
    guard: "active-workspace",
    inactiveMessage: "The conversations were not listed because this window changed workspaces.",
  },
  // The Claude Code, Codex, or OpenCode conversation an agent continues in this
  // workspace: none until its next message starts one, or why dohc can't find it.
  readAgentToolThread: {
    capabilityId: "agent.thread.read",
    scope: "workspace",
    channel: "desktop:read-agent-tool-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    result: z.union([
      z.strictObject({ threadId: z.null() }),
      z.strictObject({ threadId: ToolSessionId, title: z.string() }),
      z.strictObject({ threadId: ToolSessionId, problem: z.string().min(1) }),
    ]),
    guard: "active-workspace",
    inactiveMessage: "The thread was not read because this window changed workspaces.",
  },
  // Gives an agent a Claude Code, Codex, or OpenCode conversation to continue in this
  // workspace, or with null none, so its next message starts one. Add agent
  // calls it before it saves the agent, with the tool and memory id it will
  // save. For a saved agent, main reads both from its settings.
  chooseAgentToolThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:choose-agent-tool-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      tool: AgentToolThreadTool,
      memory: z.uuid().optional(),
      threadId: ToolSessionId.nullable(),
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not changed because this window changed workspaces.",
  },
} as const satisfies OperationTable;
