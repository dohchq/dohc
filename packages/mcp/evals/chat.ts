// Chat answers shared by the eval desktops.

type Args = Record<string, unknown>;

export const AT = 1_760_000_000_000;

export function thread(id: string, title: string, linkedPathHint?: string) {
  return {
    id,
    title,
    createdAtMs: AT,
    updatedAtMs: AT,
    ...(linkedPathHint ? { linkedPathHint } : {}),
  };
}

export function message(id: string, threadId: string, body: string, more: Args = {}) {
  return {
    id,
    threadId,
    authorKind: "human",
    authorDisplayName: "Dana",
    body,
    createdAtMs: AT,
    attachments: [],
    needsDecision: false,
    ...more,
  };
}

export function threadRead(
  read: ReturnType<typeof thread>,
  messages: ReturnType<typeof message>[],
) {
  return {
    ok: true,
    thread: read,
    dispatch: { paused: null, lastRun: null },
    messages,
    projection: {
      path: `chats/${read.id}.md`,
      readOnly: true,
      text: messages.map((each) => `${each.authorDisplayName}: ${each.body}`).join("\n"),
    },
  };
}

/** What the dohc app answers when a post starts a thread. The MCP server turns these handles into engine ids. */
export function posted(args: Args) {
  const name = String(args.group).replace(/^#/, "");
  return {
    group: { id: "ch_posted", name, slug: name.toLowerCase(), kind: "group" },
    threadId: "th_posted",
    messageId: "msg_posted",
    title: "",
  };
}
