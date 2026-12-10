// The rules a conversation is drawn by, the same on the desktop, the phone and the share page. Each client turns its
// own messages into these shapes and keeps only how it draws them.

/** Whether two moments fall on the same local calendar day. */
export function sameChatDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return (
    x.getFullYear() === y.getFullYear() &&
    x.getMonth() === y.getMonth() &&
    x.getDate() === y.getDate()
  );
}

const RUN_WINDOW_MS = 5 * 60_000;

/** What decides whether a message joins the run before it. */
export interface RunMessage {
  readonly createdAtMs: number;
  /** human, agent, automation or link. */
  readonly authorKind: string;
  readonly authorDisplayName: string;
  /**
   * Who wrote it, as finely as the client tells authors apart: the desktop's presentation group, or the display name
   * where the client knows no more.
   */
  readonly authorGroup: string;
  /** The sender's account, for a signed-in send. */
  readonly authorUserId?: string | null | undefined;
}

/**
 * Whether a message continues the run before it, and so is drawn without its own avatar and byline: the same local
 * day, the same kind of author in the same group, and less than 5 minutes apart. Every connected agent shares one
 * group, so an agent's run also needs the same name. People on a relay can share one group too, so two messages from
 * different accounts never join.
 */
export function continuesRun(previous: RunMessage | undefined, message: RunMessage): boolean {
  if (previous === undefined) return false;
  const before = previous.authorUserId ?? null;
  const after = message.authorUserId ?? null;
  return (
    sameChatDay(previous.createdAtMs, message.createdAtMs) &&
    previous.authorKind === message.authorKind &&
    previous.authorGroup === message.authorGroup &&
    (message.authorKind !== "agent" || previous.authorDisplayName === message.authorDisplayName) &&
    (before === null || after === null || before === after) &&
    message.createdAtMs - previous.createdAtMs < RUN_WINDOW_MS
  );
}
