import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { CanvasThreadLink, type canvasThreadOperations } from "../ipc/bridgeContract";
import type { OperationHandlers } from "../ipc/operationTable";
import type { T3CodeConnection } from "./t3CodeConnection";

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

// Only main holds the mapping from a local placement to a T3 thread. A synced
// canvas (including one edited on another computer) cannot name these links.
export function createCanvasThreads(deps: {
  file: string;
  connection: Pick<
    T3CodeConnection,
    | "startThread"
    | "thread"
    | "children"
    | "conversation"
    | "question"
    | "answer"
    | "forward"
    | "threadLink"
  >;
  owns(workspaceId: string): Promise<boolean>;
  open(url: string): Promise<void>;
  changed(): void;
}) {
  const t3 = deps.connection;
  let queue = Promise.resolve();
  let removed: LocalLink | undefined;
  async function load() {
    try {
      return z.array(LocalLink).parse(JSON.parse(await readFile(deps.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  async function check(scope: Scope, op: Operation) {
    op.assertCurrent();
    if (!(await deps.owns(scope.workspaceId)))
      throw new Error("Open your own home to use agent threads.");
    op.assertCurrent();
  }
  function edit<T>(scope: Scope, op: Operation, update: (links: LocalLink[]) => T) {
    const next = queue.then(async () => {
      const rows = await load();
      await check(scope, op);
      const result = update(rows);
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
  function find(rows: LocalLink[], target: Target) {
    const row = rows.find((r) => here(target, r) && r.id === target.linkId);
    if (!row) throw new Error("This thread is no longer linked to this canvas.");
    return row;
  }
  async function resolve(target: Target, op: Operation) {
    const link = find(await load(), target);
    await check(target, op);
    if (!target.childId) return link.threadId;
    // A child id is a selection, never authority to read an unrelated thread.
    const { thread } = await t3.conversation(link.threadId, op.signal);
    const page = await t3.children(thread.projectId, link.threadId, op.signal);
    if (!page.children.some((c) => c.id === target.childId))
      throw new Error("Open this child thread in T3 Code.");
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
      await check(scope, operation);
      return rows.filter((row) => here(scope, row)).map(placement);
    },
    async linkCanvasThread({ source, bounds, ...scope }, { operation }) {
      await check(scope, operation);
      let row: LocalLink;
      if (source.kind === "undo") {
        if (!removed || !here(scope, removed) || removed.id !== source.linkId)
          throw new Error("Use Link thread to add this thread again.");
        row = removed;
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
    },
    moveCanvasThread(target, { operation }) {
      return edit(target, operation, (rows) => {
        find(rows, target).bounds = target.bounds;
      });
    },
    unlinkCanvasThread(target, { operation }) {
      return edit(target, operation, (rows) => {
        removed = find(rows, target);
        rows.splice(rows.indexOf(removed), 1);
      });
    },
    async readCanvasThread(target, { operation }) {
      const link = await current(target, operation);
      const parent = await t3.conversation(link.threadId, operation.signal);
      const page = await t3.children(parent.thread.projectId, link.threadId, operation.signal);
      if (target.childId && !page.children.some((c) => c.id === target.childId))
        throw new Error("Return to the main thread to see current children.");
      const { thread, messages } = target.childId
        ? await t3.conversation(target.childId, operation.signal)
        : parent;
      const waiting =
        thread.pendingRequestCount > 0 ||
        thread.waitingForInput === true ||
        thread.status === "waiting";
      const readOnly = !!thread.readOnly || thread.archived || thread.settled;
      const questionId =
        waiting && !readOnly
          ? (await t3.thread(thread.threadId, operation.signal)).questionId
          : null;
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
      };
    },
    async sendCanvasThread(target, { operation }) {
      const threadId = await resolve(target, operation);
      const state = await t3.thread(threadId, operation.signal);
      if (state.closed || state.waitingOnPerson)
        throw new Error("Check this thread in T3 Code before sending.");
      await current(target, operation);
      await t3.forward({
        threadId,
        message: target.message,
        how: "steer",
        forwardId: target.requestId,
      });
    },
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
      return { status: id ? await t3.answer(id, target.requestId, target.answers) : "closed" };
    },
  };
  return { handlers, hasLinks: async () => (await load()).length > 0 };
}
