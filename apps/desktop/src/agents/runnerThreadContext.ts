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
  // A request asked in a thread of a conversation reads that thread: the
  // message it hangs from and every reply, wherever they sit in the stream.
  let inThread = false;
  const asking = messages.find((message) => message.id === input.askingMessageId);
  if (asking === undefined || (thread.lane === "chat" && asking.parentMessageId)) {
    const all = readable ?? (await read(null, Number.POSITIVE_INFINITY));
    const branch = thread.lane === "chat" ? threadBranch(all, input.askingMessageId) : null;
    inThread = branch !== null;
    messages =
      branch ??
      all.slice(
        Math.max(
          0,
          all.findIndex((message) => message.id === input.askingMessageId),
        ),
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
    const note = inThread
      ? `This request was asked in a thread of this conversation, so only that thread is shown. ${omitted} other ${omitted === 1 ? "message isn't" : "messages aren't"} shown.${readThem}`
      : `${omitted} earlier ${omitted === 1 ? "message in this thread isn't" : "messages in this thread aren't"} shown.${readThem}`;
    // The note goes under the thread's header, before its first message.
    return markdown.replace("\n\n", `\n${note}\n\n`);
  };
  // A thread keeps the message it hangs from; its oldest replies go first.
  const kept = inThread ? 1 : 0;
  let markdown = render(messages);
  while (
    markdown.length > RUNNER_CONTEXT_CHARS &&
    messages.length > kept + 1 &&
    messages[kept]?.id !== input.askingMessageId
  ) {
    messages = [...messages.slice(0, kept), ...messages.slice(kept + 1)];
    markdown = render(messages);
  }
  // One run can absorb several requests. Only name visible messages claimed by this run.
  const requests = messages
    .filter(
      (message) =>
        message.id === input.askingMessageId ||
        message.agentRequests?.some(
          (request) => request.runId === input.runId && request.state === "running",
        ),
    )
    .map((message) => formatMessageHandle(message.id));
  const scope = requests.length
    ? `Requests for this run: ${requests.join(", ")}\nUse other messages as context only.`
    : "The request is unavailable. Do not act on other messages.";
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
