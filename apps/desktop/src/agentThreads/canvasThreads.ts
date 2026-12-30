import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { movedBack, sameBounds } from "../canvasPlacement";
import { CanvasThreadLink, type canvasThreadOperations } from "../ipc/contracts/agentThreads";
import { actionRefusedError } from "../ipc/errorWords";
import type { OperationHandlers } from "../ipc/operationTable";
import { T3CodeError, type T3CodeAnswered } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";
import { createThreadWork } from "./threadWork";

type Scope = { workspaceId: string; canvasId: string };
type Target = Scope & { linkId: string; childId?: string };
type Operation = { assertCurrent(): void; signal: AbortSignal };
type Handlers = OperationHandlers<typeof canvasThreadOperations, unknown, Operation>;
const LocalLink = CanvasThreadLink.extend({
  workspaceId: z.string(),
  canvasId: z.uuid(),
  threadId: z.string().min(1),
});
type LocalLink = z.infer<typeof LocalLink>;
const here = (scope: Scope, row: LocalLink) =>
  scope.workspaceId === row.workspaceId && scope.canvasId === row.canvasId;
const placement = ({ id, title, bounds }: LocalLink) => ({ id, title, bounds });

/** Marks T3 Code's own no, which the control the person used shows. */
async function asked<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof T3CodeError &&
      ["not-allowed", "needs-more-access", "thread-gone"].includes(error.problem)
    )
      throw actionRefusedError(error.message, error);
    throw error;
  }
}

// Only main holds the mapping from a local placement to a T3 thread. A synced
// canvas (including one edited on another computer) cannot name these links.
export function createCanvasThreads(deps: {
  file: string;
  connection: Pick<
    T3CodeConnection,
    | "startThread"
    | "thread"
    | "children"
    | "activity"
    | "look"
    | "conversation"
    | "question"
    | "answer"
    | "forward"
    | "threadLink"
  >;
  owns(workspaceId: string): Promise<boolean>;
  canvasExists(scope: Scope): Promise<boolean>;
  open(url: string): Promise<void>;
  changed(): void;
  /** The person sent an answer to a question, and T3 Code said what became of it. */
  answered?(requestId: string, status: T3CodeAnswered): void;
}) {
  const t3 = deps.connection;
  const threadWork = createThreadWork(t3);
  let queue = Promise.resolve();
  const removed = new Map<string, { row: LocalLink; until: number }>();
  async function load() {
    try {
      return z.array(LocalLink).parse(JSON.parse(await readFile(deps.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  async function owns(scope: Pick<Scope, "workspaceId">, op: Operation) {
    op.assertCurrent();
    const owner = await deps.owns(scope.workspaceId);
    op.assertCurrent();
    return owner;
  }
  async function check(scope: Scope, op: Operation) {
    if (!(await owns(scope, op)))
      throw actionRefusedError("Open your own home to use agent threads.");
  }
  function edit<T>(scope: Scope, op: Operation, update: (links: LocalLink[]) => T) {
    const next = queue.then(async () => {
      const rows = await load();
      await check(scope, op);
      const result = update(rows);
      // An Undo or Redo that no longer applies.
      if (!result) return result;
      await atomicWriteFile(deps.file, JSON.stringify(rows) + "\n");
      deps.changed();
      return result;
    });
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  const linked = (rows: LocalLink[], target: Target) =>
    rows.find((r) => here(target, r) && r.id === target.linkId);
  function find(rows: LocalLink[], target: Target) {
    const row = linked(rows, target);
    if (!row) throw actionRefusedError("This thread is no longer linked to this canvas.");
    return row;
  }
  async function isChild(
    page: Awaited<ReturnType<typeof t3.children>>,
    parent: string,
    child: string,
    op: Operation,
  ) {
    // A question can reach the person even when its thread is beyond the first page.
    return (
      page.children.some((c) => c.id === child) ||
      (page.more && (await t3.look(child, op.signal)).subagentOf === parent)
    );
  }
  async function resolve(target: Target, op: Operation) {
    const link = find(await load(), target);
    await check(target, op);
    if (!target.childId) return link.threadId;
    // A child id is a selection, never authority to read an unrelated thread.
    const { thread } = await t3.conversation(link.threadId, op.signal);
    const page = await t3.children(thread.projectId, link.threadId, op.signal);
    if (!(await isChild(page, link.threadId, target.childId, op)))
      throw actionRefusedError("This child thread is no longer listed. Return to the main thread.");
    await current(target, op);
    return target.childId;
  }
  async function current(target: Target, op: Operation) {
    const link = find(await load(), target);
    await check(target, op);
    return link;
  }
  async function question(target: Target & { requestId: string }, op: Operation) {
    const id = await resolve(target, op);
    const state = await t3.thread(id, op.signal);
    await current(target, op);
    return state.questionId === target.requestId && !state.closed ? id : null;
  }
  const handlers: Handlers = {
    async listCanvasThreads(scope, { operation }) {
      const rows = await load();
      if (!(await owns(scope, operation))) return null;
      return rows.filter((row) => here(scope, row)).map(placement);
    },
    async readCanvasThreadWork({ workspaceId, fresh }, { operation }) {
      if (!(await owns({ workspaceId }, operation))) return [];
      const rows = await load();
      const mine = rows.filter((row) => row.workspaceId === workspaceId);
      if (!mine.length) return [];
      const threads = (of: LocalLink[]) => [...new Set(of.map((row) => row.threadId))].sort();
      const work = await threadWork.read(threads(mine), threads(rows), fresh);
      if (!(await owns({ workspaceId }, operation))) return [];
      return mine.map(({ id, canvasId, threadId }) => ({
        linkId: id,
        canvasId,
        ...(work.get(threadId) ?? { working: false, runIds: [] }),
      }));
    },
    linkCanvasThread: ({ source, bounds, ...scope }, { operation }) =>
      asked(async () => {
        await check(scope, operation);
        let row: LocalLink;
        if (source.kind === "undo") {
          const undo = removed.get(source.linkId);
          if (!undo || !here(scope, undo.row) || undo.until <= Date.now())
            throw actionRefusedError("Use Link thread to add this thread again.");
          row = undo.row;
        } else {
          const threadId =
            source.kind === "existing"
              ? source.threadId
              : (
                  await t3.startThread({
                    projectId: source.projectId,
                    title: source.title,
                    message: source.message,
                    requestId: source.requestId,
                    model: source.model && {
                      ...source.model,
                      ...(source.effort
                        ? { options: { [source.effort.id]: source.effort.value } }
                        : {}),
                    },
                  })
                ).id;
          const title =
            source.kind === "new"
              ? source.title
              : (await t3.thread(threadId, operation.signal)).title;
          row = { ...scope, id: randomUUID(), bounds, threadId, title };
        }
        return edit(scope, operation, (rows) => {
          const exists = rows.find((r) => here(scope, r) && r.threadId === row.threadId);
          if (exists) return placement(exists);
          rows.push(row);
          return placement(row);
        });
      }),
    moveCanvasThread(target, { operation }) {
      return edit(target, operation, (rows) => {
        const { from, bounds } = target;
        if (from && !linked(rows, target)) return false;
        const row = find(rows, target);
        const next = from ? movedBack(row.bounds, from, bounds) : bounds;
        if (next) row.bounds = next;
        return !!next;
      });
    },
    unlinkCanvasThread(target, { operation }) {
      return edit(target, operation, (rows) => {
        const at = linked(rows, target)?.bounds;
        if (target.from && !(at && sameBounds(at, target.from))) return null;
        const row = find(rows, target);
        rows.splice(rows.indexOf(row), 1);
        const undoUntil = Date.now() + 60_000;
        removed.set(row.id, { row, until: undoUntil });
        setTimeout(() => {
          if (removed.get(row.id)?.until === undoUntil) {
            removed.delete(row.id);
            deps.changed();
          }
        }, 60_000).unref();
        return { undoUntil };
      });
    },
    async readCanvasThread(target, { operation }) {
      const link = await current(target, operation);
      try {
        const parent = await t3.conversation(link.threadId, operation.signal);
        const page = await t3.children(parent.thread.projectId, link.threadId, operation.signal);
        if (target.childId && !(await isChild(page, link.threadId, target.childId, operation)))
          throw new Error("Return to the main thread to see current children.");
        const child = target.childId
          ? await t3.conversation(target.childId, operation.signal)
          : null;
        const { thread, messages, earlierMessages } = child ?? parent;
        // A private prompt can pause an active run without increasing the question count.
        const state =
          thread.activeRunId ||
          thread.status === "running" ||
          thread.status === "waiting" ||
          thread.pendingRequestCount ||
          thread.waitingForInput
            ? await t3.thread(thread.threadId, operation.signal)
            : null;
        const readOnly = !!thread.readOnly || thread.archived || thread.settled || !!state?.closed;
        const waiting = state?.waitingOnPerson ?? false;
        const questionId = readOnly ? null : (state?.questionId ?? null);
        await current(target, operation);
        return {
          ...page,
          title: thread.title,
          status: thread.status,
          model: thread.model,
          readOnly,
          questionId,
          waiting,
          messages,
          earlierMessages,
          finishedAtMs: { main: parent.finishedAtMs, child: child?.finishedAtMs ?? [] },
        };
      } catch (error) {
        if (
          error instanceof T3CodeError &&
          (error.problem === "not-allowed" || error.problem === "needs-more-access")
        ) {
          await current(target, operation);
          return { accessProblem: error.message };
        }
        throw error;
      }
    },
    sendCanvasThread: (target, { operation }) =>
      asked(async () => {
        const threadId = await resolve(target, operation);
        const state = await t3.thread(threadId, operation.signal);
        if (state.closed || state.waitingOnPerson)
          throw actionRefusedError("Check this thread in T3 Code before sending.");
        await current(target, operation);
        await t3.forward({
          threadId,
          message: target.message,
          how: "steer",
          forwardId: target.requestId,
        });
      }),
    async openCanvasThread(target, { operation }) {
      const url = await t3.threadLink(await resolve(target, operation));
      await current(target, operation);
      await deps.open(url);
    },
    async readCanvasThreadQuestion(target, { operation }) {
      const id = await question(target, operation);
      if (!id) return { status: "closed" };
      const result = await t3.question(id, target.requestId);
      await current(target, operation);
      return result;
    },
    async answerCanvasThreadQuestion(target, { operation }) {
      const id = await question(target, operation);
      const status = id ? await t3.answer(id, target.requestId, target.answers) : "closed";
      if (id) deps.answered?.(target.requestId, status);
      return { status };
    },
  };
  return {
    handlers,
    /** Every link on this computer, oldest first. */
    links: load,
    async hasLinks() {
      const rows = await load();
      for (const { row, until } of removed.values()) if (until > Date.now()) rows.push(row);
      for (const row of rows) if (await deps.canvasExists(row)) return true;
      return false;
    },
  };
}
