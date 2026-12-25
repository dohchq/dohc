import { randomUUID } from "node:crypto";
import { type AppOperationRefusal, isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type {
  ActionRequest,
  SettleActionRequestPayload,
  SettleActionRequestResult,
} from "../ipc/actionRequestOperations";
import type { LocalDatasetInvocation } from "./localDatasetHost";

// Calls of actions with `needsApproval` that wait for a person. A window that
// shows the workspace lists them and sends the answer. Nothing else can answer,
// so an agent that asks can't approve its own call. They last until dohc quits:
// the same call sent again asks again.

/** The most calls that wait in one workspace, and the most answered ones dohc remembers. */
const WAITING = 50;
const FINISHED = 200;

/** How a host refuses a call that would save but needs a person's yes. An action's own refusal can use the same code. */
const NEEDS_APPROVAL = "needs_approval";
export const needsPerson = (error: unknown): boolean =>
  isAppBackendRuntimeError(error) && error.refusal.code === NEEDS_APPROVAL;

/** The same call sent again, by the same agent, is the same request. */
export interface SentAction extends Pick<
  LocalDatasetInvocation,
  "datasetId" | "operationId" | "input" | "idempotencyKey"
> {
  workspaceId: string;
  /** Null for the command line. */
  agentId: string | null;
}
/** A saved result answers this from any agent, because one owner's calls share their keys. */
const callOf = ({ workspaceId, datasetId, operationId, idempotencyKey, input }: SentAction) =>
  JSON.stringify([workspaceId, datasetId, operationId, idempotencyKey, input]);
const questionOf = (sent: SentAction) => JSON.stringify([sent.agentId, callOf(sent)]);

export interface AskedAction extends SentAction {
  action: string;
  collection: string;
  /** Labels and names can repeat. These say which action of which Collection it is. */
  operation: string;
  datasetPath: string;
  /** The rules the person answers under. A yes never carries over to others. */
  rulesSha256: string;
  askedBy: string | null;
  /**
   * Runs the call with the person's yes, and says why it was refused, if it was.
   * When it throws, the call may have saved. Its key never saves twice, so it can run again.
   */
  run(): Promise<AppOperationRefusal | null>;
}

interface Request extends AskedAction {
  requestId: string;
  call: string;
  askedAtMs: number;
  state: "waiting" | "running" | "declined" | "saved" | "refused";
  /** What the action itself said, in the code dohc uses to ask. The caller hears it once. */
  refusal?: AppOperationRefusal;
  /** A run ended without an answer, so the call may have saved. */
  unsure?: true;
}

export function createActionApprovals(dependencies: {
  /** The calls that wait in this workspace changed. */
  changed(workspaceId: string): void;
  /** Makes sure a window shows the workspace, so there is somewhere to answer. */
  show(workspaceId: string): Promise<void>;
}) {
  // Oldest first.
  const requests = new Map<string, Request>();
  const isOpen = ({ state }: Request) => state === "waiting" || state === "running";
  const open = (workspaceId: string) =>
    [...requests.values()].filter(
      (request) => request.workspaceId === workspaceId && isOpen(request),
    );
  const finish = (request: Request, state: "declined" | "saved" | "refused") => {
    const same = [...requests.values()].filter(({ call }) => call === request.call);
    for (const each of state === "saved" ? same : [request]) each.state = state;
    const finished = [...requests].filter(([, request]) => !isOpen(request));
    for (const [oldest] of finished.slice(0, -FINISHED)) requests.delete(oldest);
    dependencies.changed(request.workspaceId);
  };
  const declined = (sent: SentAction): AppOperationRefusal | null => {
    const known = requests.get(questionOf(sent));
    if (known?.state !== "declined") return null;
    return {
      code: "declined",
      message: `A person declined "${known.action}", so nothing was saved.`,
    };
  };

  return {
    /** What to tell the caller of a call a person declined, or null for any other. */
    declined,

    /** The call has a saved result, so there is nothing left to answer. */
    saved(sent: SentAction): void {
      const call = callOf(sent);
      const known = [...requests.values()].find(
        (request) => request.call === call && request.state !== "saved",
      );
      if (known) finish(known, "saved");
    },

    /** Asks a person, unless this same call already waits. The answer for the caller either way. */
    async ask(asked: AskedAction): Promise<AppOperationRefusal> {
      const no = declined(asked);
      if (no) return no;
      const [call, question] = [callOf(asked), questionOf(asked)];
      const { workspaceId, action } = asked;
      const known = requests.get(question);
      if ([...requests.values()].some((each) => each.call === call && each.state === "saved")) {
        // Someone ran it while this one was on its way. A later one hears the saved result instead.
        return {
          code: NEEDS_APPROVAL,
          message: `"${action}" just ran with a person's yes. Send this same call again with the same idempotencyKey to hear the answer.`,
        };
      }
      const sameRules = known?.rulesSha256 === asked.rulesSha256;
      if (known?.refusal && sameRules) {
        requests.delete(question);
        return known.refusal;
      }
      if (known?.state === "waiting" && sameRules) {
        // The newest try is the one to run: the Collection may have moved since the first.
        known.run = asked.run;
        known.datasetPath = asked.datasetPath;
      } else if (known?.state !== "running") {
        requests.delete(question);
        if (open(workspaceId).length >= WAITING)
          throw new Error(
            `${WAITING} actions already wait for a person in this workspace, the most dohc holds. Answer one in dohc, then try again.`,
          );
        const request: Request = {
          ...asked,
          requestId: randomUUID(),
          call,
          askedAtMs: Date.now(),
          state: "waiting",
        };
        requests.set(question, request);
        dependencies.changed(workspaceId);
        try {
          await dependencies.show(workspaceId);
        } catch (cause) {
          if (requests.get(question) === request) requests.delete(question);
          dependencies.changed(workspaceId);
          throw new Error(
            `dohc could not open a window to ask a person about "${action}", so nothing was saved. Open this workspace in dohc, then try again.`,
            { cause },
          );
        }
      }
      return {
        code: NEEDS_APPROVAL,
        message: `"${action}" needs a person's yes, and dohc is asking for it in its window. Nothing is saved yet. Send this same call again with the same idempotencyKey to hear the answer.`,
      };
    },

    list: (workspaceId: string): ActionRequest[] =>
      open(workspaceId).map((request) => ({
        requestId: request.requestId,
        action: request.action,
        collection: request.collection,
        operation: request.operation,
        datasetPath: request.datasetPath,
        askedBy: request.askedBy,
        input: JSON.stringify(request.input, null, 2),
        askedAtMs: request.askedAtMs,
      })),

    async settle({
      workspaceId,
      requestId,
      decision,
    }: SettleActionRequestPayload): Promise<SettleActionRequestResult> {
      const [question, request] =
        [...requests].find(
          ([, request]) => request.requestId === requestId && request.workspaceId === workspaceId,
        ) ?? [];
      if (!question || !request || !isOpen(request))
        throw new Error("This action isn't waiting for an answer any more.");
      if (request.state === "running") throw new Error("dohc is already running this action.");
      const forget = () => {
        requests.delete(question);
        dependencies.changed(workspaceId);
      };
      if (decision === "decline") {
        // The call may have saved, so only sending it again can tell. It asks again if it has not.
        if (request.unsure) forget();
        else finish(request, "declined");
        return { refused: null };
      }
      request.state = "running";
      try {
        const refusal = await request.run();
        // The saved result answers the same call from now on, or the action itself.
        if (!refusal) {
          finish(request, "saved");
          return { refused: null };
        }
        if (refusal.code === NEEDS_APPROVAL) {
          request.refusal = refusal;
          finish(request, "refused");
        } else forget();
        const earlier = request.unsure ? " An earlier try may have saved it." : "";
        return { refused: refusal.message + earlier };
      } catch (cause) {
        // The same call, sent meanwhile, heard the saved result.
        if (requests.get(question)?.state === "saved") return { refused: null };
        request.state = "waiting";
        request.unsure = true;
        const problem = cause instanceof Error ? cause.message : "dohc heard no answer";
        throw new Error(
          `${problem.replace(/\.?$/, ".")} The action may have run anyway. You can press Run again, because it never saves twice.`,
          { cause },
        );
      }
    },

    /** A workspace that left dohc's list has no window to answer in. */
    forget(workspaceId: string): void {
      for (const [question, request] of requests)
        if (request.workspaceId === workspaceId) requests.delete(question);
    },

    /** A question and its answer end with the rules they were about. The same call sent again asks anew. */
    rulesChanged(workspaceId: string, datasetId: string): void {
      for (const [question, request] of requests)
        if (
          request.workspaceId === workspaceId &&
          request.datasetId === datasetId &&
          request.state !== "running" &&
          request.state !== "saved"
        )
          requests.delete(question);
      dependencies.changed(workspaceId);
    },
  };
}

/**
 * Refuses a change to rules that make an action wait for a person, unless it comes from
 * dohc's window. An agent could take the wait out, or add the same action without it.
 */
export function assertRulesOpenToCommands(approved: DatasetDefinition): void {
  const action = approved.operations.find(({ needsApproval }) => needsApproval);
  if (action)
    throw new Error(
      `"${action.label}" in ${approved.name} needs a person's yes each time, so only a person can change this Collection's rules or delete it, in dohc. Use askToApply to ask for a rules change.`,
    );
}
