import { OWNER_WAKE_PREFIX } from "@dohc/automation-executor/automation-chat";
import { automationWakeBody } from "../automations/automationAgentWake";
import type { AwaitableAgentDispatchStore } from "./awaitableAgentDispatchStore";
import { roomThreadTitle } from "../workspaces/roomReads";
import { formatMessageHandle, renderThreadMarkdown } from "@dohc/cli/thread-markdown";
import type { CliShowThreadResult } from "@dohc/cli/protocol";
import type {
  ChatMessage,
  ChatThreadId,
  LinkedChatStore,
  WorkspaceId,
} from "@dohc/workspace-contracts/engine";
import {
  cliGroupKind,
  FILES_GROUP,
  readThreadDispatchState,
} from "@dohc/workspace-operations/chats";

// A run sees the message that asked for it and every message after it, since
// its claim answers each request queued there. Older messages fill the rest
// of a size its agent can read at once.
export const RUNNER_CONTEXT_MESSAGES = 40;
export const RUNNER_CONTEXT_CHARS = 48_000;
// The engine's largest page, for reading a whole thread a run may read only part of.
const KEPT_SCAN_PAGE = 500;

type RunnerThreadStore = Pick<LinkedChatStore, "listMessagesPage" | "listThreadDecisions">;

interface RunnerThreadContextInput {
  store: RunnerThreadStore;
  source: Awaited<ReturnType<LinkedChatStore["getThread"]>>;
  dispatchStore: AwaitableAgentDispatchStore;
  workspaceId: WorkspaceId;
  threadId: ChatThreadId;
  askingMessageId: string;
  runId: string;
  /** How this run reads what was left out, when it can. */
  readEarlier?: string;
  /**
   * Leaves out the messages a run may not read, such as other people's in a
   * Room. Nothing then tells the run they exist: not a count, a choice one
   * made, or a heading taken from one. The run's chat reads leave them out
   * too, so it can still read the earlier messages it may.
   */
  keep?: (message: ChatMessage) => boolean;
}

function messageForMarkdown(
  message: ChatMessage,
  decisionByMessage: ReadonlyMap<
    string,
    {
      state: "open" | "resolved";
      options?: readonly string[];
      optionDetails?: readonly (string | null)[];
      chosenOption?: string;
      resolvedByMessageId?: string;
    }
  >,
): CliShowThreadResult["messages"][number] {
  const decision = decisionByMessage.get(message.id);
  return {
    id: message.id,
    author: { kind: message.author.kind, displayName: message.author.displayName },
    body:
      message.automation && message.id.startsWith(OWNER_WAKE_PREFIX)
        ? automationWakeBody(message.author.displayName, message.body)
        : message.body,
    createdAtMs: message.createdAtMs,
    ...(message.parentMessageId ? { parentMessageId: message.parentMessageId } : {}),
    ...(decision ? { decisionState: decision.state } : {}),
    ...(decision?.options && decision.options.length > 0
      ? { decisionOptions: [...decision.options] }
      : {}),
    ...(decision?.optionDetails ? { decisionOptionDetails: [...decision.optionDetails] } : {}),
    ...(decision?.chosenOption ? { decisionChosenOption: decision.chosenOption } : {}),
    ...(decision?.resolvedByMessageId ? { resolvedByMessageId: decision.resolvedByMessageId } : {}),
    attachments: message.attachments.map((attachment) => ({
      ...(attachment.objectId ? { objectId: attachment.objectId } : {}),
      ...(attachment.pathHint ? { pathHint: attachment.pathHint } : {}),
    })),
  };
}

export async function buildRunnerThreadContext(input: RunnerThreadContextInput): Promise<string> {
  const { workspaceId, threadId } = input;
  const { thread, channel, messageCount } = input.source;
  // The engine cuts a page at a byte budget, so long messages take more than one.
  const read = async (
    after: number | null,
    limit: number,
    keep: (message: ChatMessage) => boolean = () => true,
    pageSize = RUNNER_CONTEXT_MESSAGES,
  ): Promise<ChatMessage[]> => {
    const read: ChatMessage[] = [];
    do {
      const page = await input.store.listMessagesPage({
        workspaceId,
        threadId,
        ...(after === null ? {} : { afterMessageOrder: after }),
        limit: Math.min(limit - read.length, pageSize),
      });
      read.push(...page.messages.filter(keep));
      after = page.messages.length > 0 ? page.nextAfterMessageOrder : null;
    } while (after !== null && read.length < limit);
    return read;
  };
  // A run that may read only some messages counts only those.
  const readable = input.keep
    ? await read(null, Number.POSITIVE_INFINITY, input.keep, KEPT_SCAN_PAGE)
    : null;
  const readableIds = readable && new Set(readable.map((message) => message.id));
  // Treat replies to omitted messages as top-level messages, both for branching and for display.
  if (readable && readableIds) {
    for (const [index, message] of readable.entries()) {
      if (message.parentMessageId && !readableIds.has(message.parentMessageId)) {
        const { parentMessageId: _parent, ...visible } = message;
        readable[index] = visible;
      }
    }
  }
  const total = readable?.length ?? messageCount;
  const [newestMessages, decisions, dispatch] = await Promise.all([
    readable
      ? readable.slice(-RUNNER_CONTEXT_MESSAGES)
      : read(
          messageCount > RUNNER_CONTEXT_MESSAGES
            ? messageCount - RUNNER_CONTEXT_MESSAGES - 1
            : null,
          RUNNER_CONTEXT_MESSAGES,
        ),
    input.store.listThreadDecisions(workspaceId, threadId),
    readThreadDispatchState(input.dispatchStore, workspaceId, threadId),
  ]);
  const openDecisionCount = decisions.filter(
    (decision) => decision.state === "open" && (readableIds?.has(decision.messageId) ?? true),
  ).length;
  let messages = newestMessages;
  let history = readable ?? newestMessages;
  // A request asked in a thread of a conversation reads that thread: the
  // message it hangs from and every reply, wherever they sit in the stream.
  let branchRoot: string | undefined;
  const asking = messages.find((message) => message.id === input.askingMessageId);
  if (asking === undefined || (thread.lane === "chat" && asking.parentMessageId)) {
    const all = readable ?? (await read(null, Number.POSITIVE_INFINITY));
    const branch = thread.lane === "chat" ? threadBranch(all, input.askingMessageId) : null;
    branchRoot = branch?.[0]?.id;
    history = all;
    messages =
      branch ??
      all.slice(
        Math.max(
          0,
          all.findIndex((message) => message.id === input.askingMessageId),
        ),
      );
  }
  // Only requests claimed by this run can bring their questions into context.
  const requests = new Set(
    messages
      .filter(
        (message) =>
          message.id === input.askingMessageId ||
          message.agentRequests?.some(
            (request) => request.runId === input.runId && request.state === "running",
          ),
      )
      .map((message) => message.id),
  );
  // A poll answer can sit beside its question. A reply to that answer starts
  // a separate branch, so walking parent links alone loses the question.
  const replyChain = new Set(requests);
  if (branchRoot) {
    const parents = new Map(messages.map((message) => [message.id, message.parentMessageId]));
    // Set iteration visits newly added ancestors once, even for a cycle.
    for (const id of replyChain) {
      const parent = parents.get(id);
      if (parent && parents.has(parent)) replyChain.add(parent);
    }
  }
  // Desktop replies may all name the thread root. In that case the answer
  // and its correction are siblings, even when the question is nested.
  const branchIds = branchRoot ? new Set(messages.map(({ id }) => id)) : null;
  const answers = new Set(requests);
  if (branchIds) {
    // A correction can hang from either side of a poll. Find the answer
    // first, since more than one question may have been resolved by it.
    for (const { messageId, state, resolvedByMessageId: answer } of decisions) {
      if (state !== "resolved" || !answer) continue;
      if (branchIds.has(answer) || branchIds.has(messageId)) answers.add(answer);
    }
  }
  const questions = new Map<string, string>();
  for (const { messageId, state, resolvedByMessageId: answer } of decisions) {
    if (state !== "resolved" || !answer || !answers.has(answer)) continue;
    if (readableIds && (!readableIds.has(messageId) || !readableIds.has(answer))) continue;
    questions.set(messageId, answer);
  }
  const pairIds = new Set([...questions.keys(), ...questions.values()]);
  // Without a visibility filter we normally read just the tail. An answer
  // can refer to a much older poll even when it has no parent message.
  if (
    !readable &&
    history === newestMessages &&
    total > messages.length &&
    [...questions.keys()].some((id) => !messages.some((message) => message.id === id))
  ) {
    const missing = await read(
      null,
      Number.POSITIVE_INFINITY,
      (message) =>
        questions.has(message.id) && !messages.some((recent) => recent.id === message.id),
      KEPT_SCAN_PAGE,
    );
    messages = [...missing, ...messages];
  }
  let outsideReply = false;
  if (questions.size && history.length > messages.length) {
    const included = branchIds ?? new Set(messages.map((message) => message.id));
    messages = history.filter((message) => included.has(message.id) || pairIds.has(message.id));
    // A linked question or answer outside this branch can have its own
    // follow-ups. Keep branches separate but require a read before acting.
    outsideReply =
      !!branchIds &&
      history.some(
        ({ id, parentMessageId }) =>
          parentMessageId && pairIds.has(parentMessageId) && !included.has(id) && !pairIds.has(id),
      );
  }
  const decisionByMessage = new Map(
    decisions.map((decision) => [
      decision.messageId,
      {
        state: decision.state,
        ...(decision.options ? { options: decision.options } : {}),
        ...(decision.optionDetails ? { optionDetails: decision.optionDetails } : {}),
        ...(decision.resolvedByMessageId &&
        readableIds &&
        !readableIds.has(decision.resolvedByMessageId)
          ? {}
          : {
              chosenOption: decision.chosenOption,
              resolvedByMessageId: decision.resolvedByMessageId,
            }),
      },
    ]),
  );
  const render = (shown: readonly ChatMessage[]): string => {
    const markdown = renderThreadMarkdown({
      dispatch,
      thread: {
        id: thread.id,
        title: readable
          ? roomThreadTitle(channel?.name ?? "Room", thread.createdAtMs)
          : thread.title,
        group: channel
          ? {
              id: channel.id,
              name: channel.kind === "agent" ? channel.slug : channel.name,
              slug: channel.slug,
              kind: cliGroupKind(channel.kind),
            }
          : FILES_GROUP,
        commentCount: Math.max(0, total - 1),
        openDecisionCount,
      },
      messages: shown.map((message) => messageForMarkdown(message, decisionByMessage)),
    });
    const omitted = total - shown.length;
    if (omitted <= 0) return markdown;
    const readThem = input.readEarlier
      ? ` Read ${omitted === 1 ? "it" : "them"} with \`${input.readEarlier}\`.`
      : "";
    const note = branchRoot
      ? `This request was made in a reply thread. Its context includes related questions. ${omitted} other ${omitted === 1 ? "message isn't" : "messages aren't"} shown.${readThem}`
      : `${omitted} earlier ${omitted === 1 ? "message in this thread isn't" : "messages in this thread aren't"} shown.${readThem}`;
    // The note goes under the thread's header, before its first message.
    return markdown.replace("\n\n", `\n${note}\n\n`);
  };
  // Keep the root and the requests. Trim unrelated context before the reply chain.
  const untrimmed = messages.length;
  const firstRequest = messages.findIndex((message) => requests.has(message.id));
  let before = firstRequest < 0 ? messages.length - 1 : firstRequest;
  let markdown = render(messages);
  while (
    before > 0 &&
    (markdown.length > RUNNER_CONTEXT_CHARS ||
      (!branchRoot && messages.length > RUNNER_CONTEXT_MESSAGES))
  ) {
    // Prefer dropping a long aside to losing many short follow-ups.
    let drop = -1;
    for (let i = 0; i < before; i++) {
      const { id, body } = messages[i]!;
      if (id === branchRoot || pairIds.has(id) || replyChain.has(id)) continue;
      if (drop < 0 || body.length > messages[drop]!.body.length) drop = i;
      if (!branchRoot || !questions.size) break;
    }
    if (drop < 0) drop = messages.findIndex(({ id }, index) => index < before && id !== branchRoot);
    if (drop < 0) break;
    messages.splice(drop, 1);
    before--;
    markdown = render(messages);
  }
  const scope = requests.size
    ? `Requests for this run: ${[...requests].map(formatMessageHandle).join(", ")}\nUse other messages as context only.`
    : "The request is unavailable. Do not act on other messages.";
  // Any trimmed reply could change the meaning of a vote. Require a
  // reread even if the question and original answer both still fit.
  if (!branchRoot || (!outsideReply && messages.length === untrimmed)) {
    const shown = new Set(messages.map((message) => message.id));
    for (const [question, answer] of questions) {
      if (shown.has(question) && shown.has(answer)) questions.delete(question);
    }
  }
  if (questions.size) {
    // A question can exceed the prompt budget on its own. MCP reads return
    // engine IDs, while chat show prints handles in the rendered thread.
    const markers = [...new Set(questions.values())].map((id) =>
      input.readEarlier === "dohc_read_chat"
        ? `resolvedByMessageId: ${id}`
        : `answer in ${formatMessageHandle(id)}`,
    );
    const instruction = input.readEarlier
      ? `Before acting, check the full questions, answers, follow-ups and work links with \`${input.readEarlier}\`. Match ${markers.join(", ")}. If unavailable, leave dependent work untouched.`
      : "Some decision context is unavailable. Leave dependent work untouched.";
    return `${scope}\n${instruction}\n\n${markdown}`;
  }
  return `${scope}\n\n${markdown}`;
}

// The thread a reply sits in: the message it hangs from, then every reply
// under it in order. Null for a message that is not a reply.
function threadBranch(all: readonly ChatMessage[], askingMessageId: string): ChatMessage[] | null {
  const byId = new Map(all.map((message) => [message.id, message]));
  const rootOf = (message: ChatMessage): ChatMessage => {
    let root = message;
    const seen = new Set<string>();
    while (root.parentMessageId && !seen.has(root.id)) {
      seen.add(root.id);
      const parent = byId.get(root.parentMessageId);
      if (!parent) break;
      root = parent;
    }
    return root;
  };
  const asking = byId.get(askingMessageId);
  if (!asking?.parentMessageId) return null;
  const root = rootOf(asking);
  if (root.id === asking.id) return null;
  return all.filter(
    (message) =>
      message.id === root.id || (message.parentMessageId && rootOf(message).id === root.id),
  );
}
