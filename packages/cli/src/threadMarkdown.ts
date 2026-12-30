import type { CliShowMessage, CliShowThreadResult, CliStreamPosition } from "./protocol";

type ThreadMarkdownInput = Omit<CliShowThreadResult, "dispatch"> &
  Partial<Pick<CliShowThreadResult, "dispatch">>;

export function swapEnginePrefix(id: string, from: string, to: string): string {
  return id.startsWith(from) ? `${to}${id.slice(from.length)}` : id;
}

export function formatMessageHandle(id: string): string {
  return swapEnginePrefix(id, "message-", "msg_");
}

export function formatThreadHandle(id: string): string {
  return swapEnginePrefix(id, "thread-", "th_");
}

function attachmentLabel(
  attachment: ThreadMarkdownInput["messages"][number]["attachments"][number],
): string {
  return attachment.pathHint ?? attachment.objectId ?? "attachment";
}

export function counted(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function decisionCount(count: number): string {
  return count === 0 ? "none" : String(count);
}

/** The `--before` value that reads the page older than this position. */
export function formatStreamPosition(position: CliStreamPosition): string {
  return `${position.createdAtMs}:${position.lane}:${position.id}`;
}

// What an agent's client reported about itself, as people see it beside the
// name: `Claude Code 2.1, Claude Opus 5.5 (as reported)`.
function reportedAgentLabel(reported: CliShowMessage["authorReported"]): string[] {
  const product = reported?.product
    ? reported.version
      ? `${reported.product} ${reported.version}`
      : reported.product
    : undefined;
  const parts = [product, reported?.model].filter((part) => part !== undefined);
  return parts.length > 0 ? [`${parts.join(", ")} (as reported)`] : [];
}

// An agent's work report, as people see it on the thread's Work card:
// `work done https://example.com/pull/7 (as reported)`.
function workReportLabel(work: CliShowMessage["work"]): string[] {
  return work ? [`work ${work.status}${work.url ? ` ${work.url}` : ""} (as reported)`] : [];
}

/** A message's author, what its agent reported, how it came, when, and what its agents are doing. */
export function messageMetadata(message: CliShowMessage, handle: string): string[] {
  return [
    `**${message.author.displayName}**`,
    ...reportedAgentLabel(message.authorReported),
    ...workReportLabel(message.work),
    // An automation's message says so, so an agent it woke knows no
    // person wrote the request. A link holder's says it came through a link.
    ...(message.author.kind === "automation" ? ["automation"] : []),
    ...(message.author.kind === "link" ? ["link holder"] : []),
    new Date(message.createdAtMs).toISOString(),
    handle,
    ...(message.resolvedByMessageId
      ? [`answer in ${formatMessageHandle(message.resolvedByMessageId)}`]
      : []),
    ...(message.agentRequests ?? []).map((request) => {
      const failure =
        request.failureReason ??
        (request.exitCode === undefined ? undefined : `exit ${request.exitCode}`);
      return `agent ${request.agentId} ${request.state}${failure ? ` (${failure})` : ""}`;
    }),
  ];
}

export function renderThreadMarkdown(result: ThreadMarkdownInput): string {
  const { thread, messages } = result;
  const lines = [
    `# ${thread.title}`,
    `thread: ${formatThreadHandle(thread.id)} · #${thread.group.slug} · ${counted(thread.commentCount, "comment")} · open decisions: ${decisionCount(thread.openDecisionCount)}${thread.ownerOnly ? " · only its owner can read it" : ""}`,
    ...(result.dispatch ? [`dispatch: ${JSON.stringify(result.dispatch)}`] : []),
  ];
  // A vote records the original choice. Flag later discussion without
  // interpreting a reply as a replacement or counting anything off screen.
  const replies = new Map<string, number>();
  for (const { parentMessageId } of messages) {
    if (parentMessageId) replies.set(parentMessageId, (replies.get(parentMessageId) ?? 0) + 1);
  }
  for (const message of messages) {
    const metadata = messageMetadata(message, formatMessageHandle(message.id));
    const count = message.resolvedByMessageId && replies.get(message.resolvedByMessageId);
    if (count)
      metadata.push(`${count} direct ${count === 1 ? "reply" : "replies"} to answer shown`);
    if (message.parentMessageId) {
      metadata.push(`replying to ${formatMessageHandle(message.parentMessageId)}`);
    }
    if (message.decisionState) metadata.push(`needs-decision(${message.decisionState})`);
    if (message.runId) metadata.push(`run ${message.runId}`);
    lines.push("", metadata.join(" · "), message.body);
    lines.push(...renderDecisionOptions(message));
    if (message.attachments.length > 0) {
      lines.push(
        message.attachments
          .map((attachment) => `[attach: ${attachmentLabel(attachment)}]`)
          .join(" "),
      );
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderDecisionOptions(message: CliShowMessage): string[] {
  return (message.decisionOptions ?? []).map((option, index) => {
    const detail = message.decisionOptionDetails?.[index];
    const line = detail ? `${option} — ${detail}` : option;
    return option === message.decisionChosenOption ? `- [x] ${line}` : `- [ ] ${line}`;
  });
}
