import type { CliAuthor, CliGroup, CliShowMessage } from "@dohc/cli/protocol";
import {
  formatMessageHandle as cliMessageId,
  formatThreadHandle as cliThreadId,
  swapEnginePrefix,
} from "@dohc/cli/thread-markdown";
import type {
  ChatChannelSummary,
  ChatMessage,
  ChatReaction,
  ChatStreamItem,
  ChatThread,
} from "@dohc/workspace-contracts/engine";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";

export { cliMessageId, cliThreadId, swapEnginePrefix as engineIdForHandle };

function cliChannelId(id: string): string {
  return swapEnginePrefix(id, "channel-", "ch_");
}

// The engine's `channel` kind is a Group everywhere a reader sees it.
export function cliGroupKind(kind: ChatChannelSummary["kind"]): CliGroup["kind"] {
  return kind === "channel" ? "group" : kind;
}

// A thread linked to a file belongs to no engine channel; it lists here.
export const FILES_GROUP: CliGroup = {
  id: "files",
  name: "files",
  slug: "files",
  kind: "group",
};

export function groupForCli(
  channel: Pick<ChatChannelSummary, "id" | "kind" | "name" | "slug" | "purpose">,
): CliGroup {
  return {
    id: cliChannelId(channel.id),
    name: channel.kind === "agent" ? channel.slug : channel.name,
    slug: channel.slug,
    kind: cliGroupKind(channel.kind),
    ...(channel.purpose ? { purpose: channel.purpose } : {}),
  };
}

export function authorForCli(message: ChatMessage): CliAuthor {
  return {
    kind: message.author.kind,
    displayName: message.author.displayName,
  };
}

export function rawChatThread(thread: ChatThread) {
  return {
    id: thread.id,
    title: thread.title,
    createdAtMs: thread.createdAtMs,
    updatedAtMs: thread.updatedAtMs,
    ...(thread.linkedFile?.pathHint ? { linkedPathHint: thread.linkedFile.pathHint } : {}),
  };
}

// A message's active reactions, each by its author. A message with none has no field.
function rawReactions(reactions: readonly ChatReaction[]) {
  return reactions.length === 0
    ? {}
    : {
        reactions: reactions.map((reaction) => ({
          emoji: reaction.emoji,
          authorId: reaction.author.authorId,
          authorKind: reaction.author.kind,
          authorDisplayName: reaction.author.displayName,
          atMs: reaction.atMs,
        })),
      };
}

export function rawChatMessage(
  message: ChatMessage,
  decision: ChatStreamItem["decision"],
  reactions: readonly ChatReaction[],
  audience: "cli" | "phone",
) {
  // A phone matches a comparison saved on the canvas by attachment ID, never by list order.
  const picturePoll =
    audience === "phone" &&
    message.deletedAtMs === undefined &&
    decision?.threadId === message.threadId &&
    decision.messageId === message.id &&
    decision.options?.length === 2;
  return {
    id: message.id,
    threadId: message.threadId,
    authorKind: message.author.kind,
    authorDisplayName: message.author.displayName,
    ...(message.authorOwnerDisplayName
      ? { authorOwnerDisplayName: message.authorOwnerDisplayName }
      : {}),
    // The sender's account, as each reaction's authorId gives it, so a reader can tell two people with one name apart.
    ...(message.authorUserId ? { authorUserId: message.authorUserId } : {}),
    body: message.body,
    createdAtMs: message.createdAtMs,
    ...(message.parentMessageId ? { parentMessageId: message.parentMessageId } : {}),
    attachments: message.attachments.map((attachment) => {
      const { objectId, pathHint } = attachment;
      const picture =
        picturePoll &&
        attachment.threadId === message.threadId &&
        attachment.messageId === message.id &&
        attachment.headingAnchor === undefined &&
        objectId &&
        pathHint &&
        fileKindForPath(pathHint).displayKind === "image";
      return {
        ...(objectId ? { objectId } : {}),
        ...(pathHint ? { pathHint } : {}),
        ...(picture ? { attachmentId: attachment.attachmentId } : {}),
      };
    }),
    needsDecision: decision !== undefined,
    ...(decision
      ? {
          decisionState: decision.state,
          ...(decision.options ? { options: [...decision.options] } : {}),
          ...(decision.optionDetails ? { optionDetails: [...decision.optionDetails] } : {}),
          ...(decision.chosenOption ? { chosenOption: decision.chosenOption } : {}),
          ...(decision.resolvedByMessageId
            ? { resolvedByMessageId: decision.resolvedByMessageId }
            : {}),
        }
      : {}),
    ...rawReactions(reactions),
    ...agentRequestsFor(message),
    ...reportedFor(message),
    ...(message.work ? { work: { ...message.work } } : {}),
    ...(message.deletedAtMs === undefined ? {} : { deletedAtMs: message.deletedAtMs }),
  };
}

export function cliShowMessage(
  message: ChatMessage,
  decision: ChatStreamItem["decision"],
): CliShowMessage {
  return {
    id: cliMessageId(message.id),
    author: authorForCli(message),
    body: message.body,
    createdAtMs: message.createdAtMs,
    ...(message.parentMessageId ? { parentMessageId: cliMessageId(message.parentMessageId) } : {}),
    ...(decision
      ? {
          decisionState: decision.state,
          ...(decision.options ? { decisionOptions: [...decision.options] } : {}),
          ...(decision.optionDetails ? { decisionOptionDetails: [...decision.optionDetails] } : {}),
          ...(decision.chosenOption ? { decisionChosenOption: decision.chosenOption } : {}),
          ...(decision.resolvedByMessageId
            ? { resolvedByMessageId: cliMessageId(decision.resolvedByMessageId) }
            : {}),
        }
      : {}),
    attachments: message.attachments.map((attachment) => ({
      ...(attachment.objectId ? { objectId: attachment.objectId } : {}),
      ...(attachment.pathHint ? { pathHint: attachment.pathHint } : {}),
    })),
    ...agentRequestsFor(message),
    ...reportedFor(message),
    ...(message.work ? { work: { ...message.work } } : {}),
  };
}

// What an agent's client reported about itself, so an agent reading the
// chat sees what a person sees beside the name.
function reportedFor(message: ChatMessage) {
  return message.authorReported ? { authorReported: { ...message.authorReported } } : {};
}

// The agents still asked to answer a message, as the engine reports them.
function agentRequestsFor(message: ChatMessage) {
  return message.agentRequests?.length
    ? { agentRequests: message.agentRequests.map((request) => ({ ...request })) }
    : {};
}
