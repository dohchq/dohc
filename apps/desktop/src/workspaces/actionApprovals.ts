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

/** The most calls that wait in one workspace, and the most declined ones dohc remembers. */
const WAITING = 50;
const DECLINED = 200;

/** How a host refuses a call that would save but needs a person's yes. */
export const NEEDS_APPROVAL = "needs_approval";
export const needsPerson = (error: unknown): boolean =>
  isAppBackendRuntimeError(error) && error.refusal.code === NEEDS_APPROVAL;

export interface AskedAction extends Pick<
  LocalDatasetInvocation,
  "datasetId" | "operationId" | "input" | "idempotencyKey"
> {
  workspaceId: string;
  action: string;
  collection: string;
  askedBy: string | null;
  /**
   * Runs the call with the person's yes, and says why the action refused it, if it did.
   * When it throws, the call may have saved. Its key never saves twice, so it can run again.
   */
  run(): Promise<AppOperationRefusal | null>;
}

interface Request extends AskedAction {
  requestId: string;
  askedAtMs: number;
  state: "waiting" | "running" | "declined";
}

/** The same call sent again is the same request. */
const callOf = ({ workspaceId, datasetId, operationId, idempotencyKey, input }: AskedAction) =>
  JSON.stringify([workspaceId, datasetId, operationId, idempotencyKey, input]);

export function createActionApprovals(dependencies: {
  /** The calls that wait in this workspace changed. */
  changed(workspaceId: string): void;
  /** Makes sure a window shows the workspace, so there is somewhere to answer. */
  show(workspaceId: string): Promise<void>;
}) {
  // Oldest first.
  const requests = new Map<string, Request>();
  const open = (workspaceId: string) =>
    [...requests.values()].filter(
      (request) => request.workspaceId === workspaceId && request.state !== "declined",
    );

  return {
    /** Asks a person, or tells what came of asking. The answer for the caller either way. */
    async ask(asked: AskedAction): Promise<AppOperationRefusal> {
      const call = callOf(asked);
      const { workspaceId, action } = asked;
      const known = requests.get(call);
      if (known?.state === "declined")
        return {
          code: "declined",
          message: `A person declined "${action}", so nothing was saved.`,
        };
      if (known)
        // The rules can have changed since, and only the newest call runs under them.
        known.run = asked.run;
      else {
        if (open(workspaceId).length >= WAITING)
          throw new Error(
            `${WAITING} actions already wait for a person in this workspace, the most dohc holds. Answer one in dohc, then try again.`,
          );
        requests.set(call, {
          ...asked,
          requestId: randomUUID(),
          askedAtMs: Date.now(),
          state: "waiting",
        });
        dependencies.changed(workspaceId);
        try {
          await dependencies.show(workspaceId);
        } catch (cause) {
          requests.delete(call);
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
      open(workspaceId).map(({ requestId, action, collection, askedBy, input, askedAtMs }) => ({
        requestId,
        action,
        collection,
        askedBy,
        input: JSON.stringify(input, null, 2),
        askedAtMs,
      })),

    async settle({
      workspaceId,
      requestId,
      decision,
    }: SettleActionRequestPayload): Promise<SettleActionRequestResult> {
      const [call, request] =
        [...requests].find(
          ([, request]) => request.requestId === requestId && request.workspaceId === workspaceId,
        ) ?? [];
      if (!call || !request || request.state === "declined")
        throw new Error("This action isn't waiting for an answer any more.");
      if (request.state === "running") throw new Error("dohc is already running this action.");
      if (decision === "decline") {
        request.state = "declined";
        const declined = [...requests].filter(([, { state }]) => state === "declined");
        for (const [oldest] of declined.slice(0, -DECLINED)) requests.delete(oldest);
        dependencies.changed(workspaceId);
        return { refused: null };
      }
      request.state = "running";
      try {
        const refusal = await request.run();
        // The saved result, or the action itself, answers the same call from now on.
        requests.delete(call);
        dependencies.changed(workspaceId);
        return { refused: refusal?.message ?? null };
      } catch (error) {
        request.state = "waiting";
        throw error;
      }
    },

    /** A workspace that left dohc's list has no window to answer in. */
    forget(workspaceId: string): void {
      for (const [call, request] of requests)
        if (request.workspaceId === workspaceId) requests.delete(call);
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
