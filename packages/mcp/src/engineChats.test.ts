import { DohcCliError } from "@dohc/cli/errors";
import {
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliVerb,
} from "@dohc/cli/protocol";
import { access, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  deleteMessage,
  DOHC_TRANSPORT_UNAVAILABLE_REASON,
  replyToChat,
  startGroupChat,
  type ToolContext,
} from "./tools";

const moment = {
  id: "moment_1",
  recordedAtMs: 10,
  source: "workspace-engine" as const,
  operation: "write" as const,
  path: "notes/agenda.md",
  versionId: "main",
  fileCount: 1 as const,
};

const thread = {
  id: "thread-1",
  title: "Agenda review",
  createdAtMs: 10,
  updatedAtMs: 20,
  linkedPathHint: "notes/agenda.md",
};

const message = {
  id: "message-1",
  threadId: thread.id,
  authorKind: "agent" as const,
  authorDisplayName: "Nova",
  body: "On it.",
  createdAtMs: 20,
  attachments: [{ objectId: "object_1", pathHint: "notes/agenda.md" }],
  needsDecision: true,
  decisionState: "resolved" as const,
  options: ["Ship", "Hold"],
  chosenOption: "Ship",
  resolvedByMessageId: "message-2",
  parentMessageId: "message-0",
};

const PROVENANCE_WARNING =
  "Message posted, but agent-run provenance could not be recorded after 3 attempts; recovery will continue in the background.";

const results = {
  moments: {
    changes: [{ ...moment, files: [{ path: moment.path, operation: moment.operation }] }],
    count: 1,
    totalAvailable: 1,
    hasMore: false,
    cursorMs: 10,
  },
  moment: {
    ok: true,
    change: {
      ...moment,
      files: [{ path: moment.path, operation: moment.operation }],
      before: null,
      after: { path: moment.path, text: "# Agenda\n" },
    },
  },
  fileChats: {
    ok: true,
    path: moment.path,
    fileObjectId: "object_1",
    threads: [{ ...thread, quote: "the agenda", resolved: true }],
  },
  chat: {
    ok: true,
    dispatch: { paused: null, lastRun: null },
    thread,
    messages: [message],
    projection: {
      path: ".dohc/chats/thread-1.md",
      readOnly: true,
      text: "# Agenda review\n",
    },
  },
  groupsFull: {
    ok: true,
    groups: [
      {
        id: "channel-1",
        channelWireId: "wire",
        name: "General",
        slug: "general",
        kind: "group" as const,
        threadCount: 1,
        threads: [
          {
            id: thread.id,
            title: thread.title,
            messageCount: 1,
            unreadCount: 0,
            updatedAtMs: thread.updatedAtMs,
          },
        ],
      },
    ],
  },
  // The desktop answers post/reply with the CLI's short display handles.
  post: {
    group: { id: "ch_1", name: "General", slug: "general", kind: "group" as const },
    threadId: "th_2",
    messageId: "msg_2",
    title: "Agenda review",
  },
  reply: {
    threadId: "th_1",
    messageId: "msg_3",
    parentMessageId: "msg_1",
    resolvedMessageId: "msg_1",
    warning: PROVENANCE_WARNING,
  },
  chatDelete: { threadId: "thread-1", messageId: "message-1", deleted: true as const },
  react: { threadId: "th_1", messageId: "msg_1", emoji: "✅", state: "added" as const },
} satisfies {
  [
    Verb in Extract<
      CliVerb,
      | "moments"
      | "moment"
      | "fileChats"
      | "chat"
      | "groupsFull"
      | "post"
      | "reply"
      | "react"
      | "chatDelete"
    >
  ]: CliResultByVerb[Verb];
};

async function withWorkspace<T>(fn: (ctx: ToolContext) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "dohc-mcp-cli-proxy-test-"));
  const root = join(base, "ws");
  const home = join(base, "home");
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  try {
    return await fn({ root, home });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function recordingContext(base: ToolContext): {
  ctx: ToolContext;
  requests: CliRequestWithoutToken[];
} {
  const requests: CliRequestWithoutToken[] = [];
  const ctx: ToolContext = {
    ...base,
    request: vi.fn(async (request: CliRequestWithoutToken) => {
      requests.push(request);
      return results[request.verb as keyof typeof results];
    }),
  };
  return { ctx, requests };
}

describe("desktop CLI proxy", () => {
  it("reports a desktop refusal as a failed tool result carrying the desktop's reason", async () => {
    await withWorkspace(async (base) => {
      const ctx: ToolContext = {
        ...base,
        request: async (request) => {
          throw new DohcCliError(
            request.verb === "post"
              ? "dohc: No Group matches nope. Run dohc chat groups to list them."
              : "dohc: message is not an open decision: msg_1",
          );
        },
      };

      await expect(startGroupChat(ctx, { group: "nope", body: "Must not post" })).resolves.toEqual({
        ok: false,
        reason: "dohc: No Group matches nope. Run dohc chat groups to list them.",
      });
      await expect(
        replyToChat(ctx, { threadId: thread.id, resolve: message.id, body: "Must not post" }),
      ).resolves.toEqual({
        ok: false,
        reason: "dohc: message is not an open decision: msg_1",
      });
    });
  });

  it("always asks for the owner-only rule when it deletes a message", async () => {
    await withWorkspace(async (base) => {
      const { ctx, requests } = recordingContext({ ...base, runId: "run_1" });

      await expect(deleteMessage(ctx, { messageId: message.id })).resolves.toEqual({
        ok: true,
        threadId: "thread-1",
        messageId: "message-1",
        deleted: true,
      });

      expect(requests.map((request) => [request.verb, request.args])).toEqual([
        ["chatDelete", { cwd: base.root, actor: "agent", message: message.id, ownerOnly: true }],
      ]);
    });
  });
});

describe("desktop unavailable failures", () => {
  it("write tools with desktop down return ok:false and do not touch the filesystem", async () => {
    await withWorkspace(async (base) => {
      const ctx: ToolContext = {
        ...base,
        request: async () => {
          throw new DohcCliError("desktop app not running");
        },
      };

      await expect(
        startGroupChat(ctx, { group: "general", body: "Must not be stored" }),
      ).resolves.toEqual({
        ok: false,
        reason: DOHC_TRANSPORT_UNAVAILABLE_REASON,
      });
      await expect(
        replyToChat(ctx, { threadId: thread.id, body: "Must not be stored" }),
      ).resolves.toEqual({
        ok: false,
        reason: DOHC_TRANSPORT_UNAVAILABLE_REASON,
      });
      await expect(readdir(base.root)).resolves.toEqual([]);
      await expect(readdir(base.home)).resolves.toEqual([]);
      await expect(access(join(base.root, ".dohc"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
