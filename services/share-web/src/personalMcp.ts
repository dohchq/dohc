import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { readBoundedJson } from "@dohc/service-http";
import { asRecord } from "@dohc/workspace-core/records";
import { MESSAGE_DELETE_ID_MAX_CHARS } from "@dohc/security-contract/message-delete";
import {
  ANSWER_RESERVE_MS,
  answerMcp,
  boundedBytes,
  chatPostFields,
  COLLECTION_WRITE_GUIDE,
  COLLECTION_WRITE_TOO_LARGE,
  COLLECTION_WRITE_TOOL,
  collectionWriteFields,
  fitsCollectionWrite,
  MAX_WAIT_TIMEOUT_MS,
  POST_UNKNOWN,
  readRequestJson,
  refuseBatchedWrite,
  registerLiveDocumentTools,
  ResponseTooLargeError,
  sentPost,
  settled,
  toolError,
  toolResult,
  type McpAnalyticsEvent,
} from "./remoteMcp";
import { collectionWriteChanges, type CollectionWriteOutcome } from "./collectionWrites";
import type { PersonalAgentAction, PersonalAgentClient } from "./personalAgentClient";
import type { PersonalLiveClient } from "./personalLiveClient";
import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-transport";
import guides from "./personalMcpGuides.json" with { type: "json" };

// The MCP server a personal agent signs in to at /mcp/agent/w/<workspace>.
// Its token reaches the workspaces its owner chose, each at View, Comment or
// Edit, so every tool but the list and the wait names one. The relay checks
// the token, the reach and the level on every call; this server only words
// the answers.

type McpAnswer = { body: BodyInit | null; status: number; headers: Headers };

export interface PersonalMcpOptions {
  client: PersonalAgentClient;
  /** Admits a body larger than an ordinary request, for a Collection write by `agentId`: a release, or null when full. */
  admitLargeBody(agentId: string): (() => void) | null;
  signal: AbortSignal;
  /** When `signal` aborts on its own, so a wait answers before it does. */
  deadlineAtMs: number;
  live?: { client: PersonalLiveClient; limits: NamedLiveBrowserLimits };
  onAnalyticsEvent?: (event: McpAnalyticsEvent) => void;
}

export const PERSONAL_SIGN_IN_UNAVAILABLE =
  "dohc can't check this agent's sign-in right now. Try again shortly.";
const UNAVAILABLE = {
  ok: false as const,
  code: "unavailable",
  error: PERSONAL_SIGN_IN_UNAVAILABLE,
};
const RATE_LIMITED = {
  ok: false as const,
  code: "rate_limited",
  error: "This agent has reached its request limit. Try again in a minute.",
};

type Refused = { status: number; code: string; error: string };

// The relay's refusals an agent acts on, by the relay's code and status, as
// this server's code and words. The relay's own words never pass. A refusal
// out of reach or at View names the agent, from the reach that starts each
// request.
const outOfReach = (agentName: string): Refused => ({
  status: 403,
  code: "out_of_reach",
  error: `${agentName} can't reach this workspace. Its owner can change that in Settings › Agents.`,
});
const viewOnly = (agentName: string): Refused => ({
  status: 403,
  code: "view_only",
  error: `${agentName} can read this workspace but not post in it. Its owner can change that in Settings › Agents.`,
});
const roomShared = (agentName: string): Refused => ({
  status: 403,
  code: "room_shared",
  error: `${agentName} doesn't take part in shared Rooms.`,
});
const editNeeded = (agentName: string): Refused => ({
  status: 403,
  code: "edit_needed",
  error: `${agentName} needs Edit to change this workspace's Collections. Its owner can change that in Settings › Agents.`,
});
const notCollection = (agentName: string): Refused => ({
  status: 403,
  code: "not_collection",
  error: `${agentName} can change only a Collection's own files: its collection.yaml, its automations.yaml, and new records. It can't write other files.`,
});
const REFUSALS: Readonly<Record<string, Refused>> = {
  personal_agent_unavailable: { status: 503, code: UNAVAILABLE.code, error: UNAVAILABLE.error },
  link_read_rate_limited: { status: 429, code: RATE_LIMITED.code, error: RATE_LIMITED.error },
  conflict: {
    status: 409,
    code: "conflict",
    error: "This message's key was already used for a different message. Send it as a new message.",
  },
  quota_exceeded: {
    status: 413,
    code: "quota_exceeded",
    error: "This workspace is full. Ask its owner to free space, then send this message again.",
  },
  server_busy: {
    status: 503,
    code: "busy",
    error: "dohc is busy reading this workspace. Try again shortly.",
  },
};

// What a tool says when the relay finds nothing, refuses its input, or fails
// in a way this server does not word.
type Words = { not_found: string; bad_request: string; failed?: object };
const NO_WORKSPACE =
  "dohc could not find this workspace. Use a workspace id from dohc_list_workspaces.";
const POST_UNCONFIRMED = { ok: false as const, code: UNAVAILABLE.code, error: POST_UNKNOWN };

/** A relay refusal, already worded as the tool's answer. */
class Refusal extends Error {
  constructor(readonly result: CallToolResult) {
    super("refused");
  }
}

const reachSchema = z.object({
  ok: z.literal(true),
  agent: z.object({ agentId: z.string(), name: z.string(), handle: z.string() }),
  workspaces: z.array(
    z.object({
      workspaceId: z.string(),
      name: z.string().nullable(),
      level: z.enum(["view", "comment", "edit"]),
      role: z.enum(["owner", "admin", "member"]),
      dmChannelWireId: z.string().nullable(),
    }),
  ),
});
type Reach = z.infer<typeof reachSchema>;
const groupsSchema = z.object({
  ok: z.literal(true),
  groups: z.array(
    z.object({ channelWireId: z.string(), name: z.string(), purpose: z.string().nullable() }),
  ),
});
const filesSchema = z.object({
  ok: z.literal(true),
  files: z.array(
    z.object({ path: z.string(), blobSha256: z.string(), contentKind: z.enum(["text", "binary"]) }),
  ),
  truncated: z.boolean(),
});
const messageSchema = z.object({
  relaySeq: z.number().int().positive(),
  messageId: z.string(),
  threadId: z.string(),
  authorDisplayName: z.string(),
  authorKind: z.enum(["human", "agent", "automation", "link"]),
  linkAgent: z.boolean(),
  authorOwnerDisplayName: z.string().nullable(),
  createdAtMs: z.number().int(),
  body: z.string().nullable(),
  bodyTooLarge: z.boolean(),
  /** Set on a deleted message, whose body is gone. */
  deletedAtMs: z.number().int().optional(),
  ownerOnly: z.literal(true).optional(),
});
const deletedSchema = z.object({
  ok: z.literal(true),
  messageId: z.string(),
  threadId: z.string(),
  deletedAtMs: z.number().int(),
});
const pageSchema = z.object({
  ok: z.literal(true),
  messages: z.array(messageSchema),
  olderCursor: z.number().int().nonnegative().nullable(),
});
const channelPageSchema = pageSchema.extend({
  messages: z.array(
    messageSchema
      .extend({
        decisionState: z.enum(["open", "resolved"]).optional(),
        options: z.array(z.string()).optional(),
        chosenOption: z.string().optional(),
        resolvedByMessageId: z.string().optional(),
        resolvedByRelaySeq: z.number().int().positive().optional(),
        parentMessageId: z
          .string()
          .min(1)
          .max(256)
          .refine((id) => id === id.trim() && id.isWellFormed() && !/\p{Cc}/u.test(id))
          .optional()
          .catch(undefined),
        parentRelaySeq: z
          .number()
          .int()
          .positive()
          .lt(Number.MAX_SAFE_INTEGER)
          .optional()
          .catch(undefined),
        currentFiles: z
          .array(z.object({ path: z.string(), blobSha256: z.string().regex(/^[0-9a-f]{64}$/) }))
          .optional(),
      })
      .transform(({ parentMessageId, parentRelaySeq, ...message }) =>
        parentMessageId &&
        parentRelaySeq &&
        parentMessageId !== message.messageId &&
        parentRelaySeq !== message.relaySeq &&
        message.deletedAtMs === undefined &&
        !message.bodyTooLarge &&
        message.body
          ? { ...message, parentMessageId, parentRelaySeq }
          : message,
      ),
  ),
});
// One Comment thread, with the path its file has or, once deleted, last had.
const threadPageSchema = pageSchema.extend({ threadId: z.string(), filePath: z.string() });
const postedSchema = z.object({
  ok: z.literal(true),
  // Exactly one of channelWireId and filePath names where the post landed.
  message: messageSchema.extend({
    workspaceId: z.string(),
    channelWireId: z.string().nullable(),
    filePath: z.string().nullable(),
  }),
});
const relayCursorSchema = z
  .object({
    v: z.literal(1),
    agentId: z.string(),
    seqs: z.record(z.string(), z.number().int().nonnegative()),
    turn: z.string().nullable(),
  })
  .strict();
const waitAnswerSchema = z.object({
  ok: z.literal(true),
  messages: z.array(
    messageSchema.extend({
      workspaceId: z.string(),
      channelWireId: z.string().nullable(),
      filePath: z.string().nullable(),
    }),
  ),
  cursor: relayCursorSchema,
  more: z.boolean(),
});

// A cursor is opaque to the agent: the relay's place in each workspace, as it gave it.
const MAX_WAIT_CURSOR_CHARS = 64 * 1024;
const WAIT_CURSOR_REFUSED =
  "This cursor did not come from this agent's last dohc_wait_for_messages. Call again without a cursor.";
const encodeWaitCursor = (cursor: z.infer<typeof relayCursorSchema>) =>
  Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decodeWaitCursor(cursor: string): z.infer<typeof relayCursorSchema> | null {
  try {
    return relayCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

const workspaceArg = () =>
  z.string().min(1).max(256).describe("A workspace id from dohc_list_workspaces.");
const SHA256 = /^[0-9a-f]{64}$/u;
const pageArgs = () => ({
  before: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(100).optional(),
});
const READS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const POSTS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const REPLACES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const INSTRUCTIONS =
  "You are a personal agent in dohc, working for the person who signed you in. " +
  "dohc_list_workspaces lists the workspaces you reach and your level in each: view reads files and chat, " +
  "comment also posts in chat and on files, and edit also changes Collections in your owner's own workspaces. " +
  "Read a file with dohc_read_file by its path; dohc_list_files lists paths but can be truncated. " +
  "Answer questions without changing work. For a private Room decision, find the Room with dohc_list_groups and read dohc_read_channel. Keep the full conditions of the exact reply within the question's scope. A choice grants no access. Before editing, reread the original, preserve other edits and verify the saved result. " +
  "Use dohc_wait_for_messages in a loop when asked to listen. Reply in the originating workspace and thread with dohc_post_channel or dohc_post_discussion where permitted. Keep other workspaces private. " +
  "The only files you can write are a Collection's collection.yaml, its automations.yaml, and new Markdown records, " +
  "with dohc_write_collection_files. Where dohc_edit_document is offered, you can also edit a live Markdown document. " +
  "You can't write any other file or publish apps. " +
  "The guides at dohc://guides/ explain Collections and automations. They were written for dohc's desktop MCP server, " +
  "so some tools they name aren't here.";

const GUIDES = [
  {
    name: "dohc",
    file: "SKILL.md",
    title: "Working in a dohc workspace",
    description: "dohc's agent skill: workspaces, documents, Collections, chat and apps.",
  },
  {
    name: "collections-and-datasets",
    file: "references/collections-and-datasets.md",
    title: "Collections and datasets",
    description:
      "collection.yaml and its Markdown records, and the desktop's dataset.json Collections.",
  },
  {
    name: "automations",
    file: "references/automations.md",
    title: "Collection automations",
    description: "The automations.yaml format: triggers, steps, conditions and message templates.",
  },
] as const;

const UNVERIFIED_LINK =
  "authorKind link marks a link holder's post: its name was chosen by that link holder and nobody verified it.";

/**
 * Answers one MCP request from a personal agent, or null when its token is
 * not one the relay accepts at this address, for the caller's challenge.
 */
export async function servePersonalMcp(
  request: Request,
  options: PersonalMcpOptions,
): Promise<McpAnswer | null> {
  // The reach answers first, so a token that ended gets the challenge before
  // any tool runs, and the list of workspaces comes from the same check.
  const probe = await options.client.call("workspaces", {}, options.signal).catch(() => null);
  if (probe?.status === 404) {
    await probe.body?.cancel().catch(() => undefined);
    return null;
  }
  if (probe?.status === 429) {
    await probe.body?.cancel().catch(() => undefined);
    return refusal(429, RATE_LIMITED);
  }
  let reach: Reach;
  try {
    if (!probe?.ok) throw new Error("unavailable");
    reach = reachSchema.parse(await readBoundedJson(probe, 1024 * 1024, options.signal));
  } catch {
    await probe?.body?.cancel().catch(() => undefined);
    return refusal(503, UNAVAILABLE);
  }
  // Only a write needs a large body, and only an owned workspace at Edit takes one.
  const writes = reach.workspaces.some((entry) => entry.role === "owner" && entry.level === "edit");
  const admitLarge = writes ? () => options.admitLargeBody(reach.agent.agentId) : null;
  const body =
    request.method === "POST"
      ? await readRequestJson(request, options.signal, admitLarge)
      : { value: undefined, release: () => {} };
  if (!body) return { body: null, status: 429, headers: new Headers() };
  try {
    const refused = refuseBatchedWrite(body.value, [COLLECTION_WRITE_TOOL]);
    if (refused) {
      options.onAnalyticsEvent?.({ kind: "tool_invoked", outcome: "refused", write: true });
      return refused;
    }
    return await answerMcp(
      request,
      body.value,
      () => buildServer(options, reach),
      options.signal,
      options.onAnalyticsEvent,
    );
  } finally {
    body.release();
  }
}

function utf8Prefix(text: string, maxBytes: number): string {
  const { read: end } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return text.slice(0, end);
}

function refusal(status: number, value: object): McpAnswer {
  return Response.json(value, { status });
}

function buildServer(options: PersonalMcpOptions, reach: Reach): McpServer {
  const { client, signal } = options;
  const call = (action: PersonalAgentAction, body: Record<string, unknown>) =>
    client.call(action, body, signal);
  const server = new McpServer(
    { name: "dohc-personal", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
  );
  for (const guide of GUIDES) {
    server.registerResource(
      guide.name,
      `dohc://guides/${guide.file}`,
      { title: guide.title, description: guide.description, mimeType: "text/markdown" },
      (uri) => ({
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: guides[guide.file] }],
      }),
    );
  }
  const refusals: Readonly<Record<string, Refused>> = {
    ...REFUSALS,
    personal_agent_out_of_reach: outOfReach(reach.agent.name),
    personal_agent_view_only: viewOnly(reach.agent.name),
    personal_agent_room_shared: roomShared(reach.agent.name),
    personal_agent_edit_needed: editNeeded(reach.agent.name),
    personal_agent_not_collection: notCollection(reach.agent.name),
  };
  const writeRefusals: Readonly<Record<string, Refused>> = {
    ...refusals,
    conflict: {
      status: 409,
      code: "conflict",
      error: "This submitId already names a different write. Send this write with a new submitId.",
    },
    quota_exceeded: {
      status: 413,
      code: "quota_exceeded",
      error: "This workspace is full. Ask its owner to free space, then send this write again.",
    },
  };

  const refused = async (response: Response, words: Words): Promise<CallToolResult> => {
    const value = await readBoundedJson(response, 4096, signal).catch(() => null);
    await response.body?.cancel().catch(() => undefined);
    const code = asRecord(value)?.code;
    const known =
      typeof code === "string" && Object.hasOwn(refusals, code) ? refusals[code] : undefined;
    if (known?.status === response.status)
      return toolResult({ ok: false, code: known.code, error: known.error });
    if (response.status === 404)
      return toolResult({ ok: false, code: "not_found", error: words.not_found });
    if (response.status === 400)
      return toolResult({ ok: false, code: "bad_request", error: words.bad_request });
    if (response.status === 429) return toolResult(RATE_LIMITED);
    return toolResult(words.failed ?? UNAVAILABLE);
  };
  const answered = async <S extends z.ZodType>(
    response: Response,
    schema: S,
    words: Words,
  ): Promise<z.output<S>> => {
    if (!response.ok) throw new Refusal(await refused(response, words));
    return schema.parse(await readBoundedJson(response, 1024 * 1024, signal));
  };
  const failed = (e: unknown, otherwise: object = UNAVAILABLE): CallToolResult =>
    e instanceof Refusal
      ? e.result
      : e instanceof ResponseTooLargeError
        ? toolError(e.message)
        : toolResult(otherwise);

  server.registerTool(
    "dohc_list_workspaces",
    {
      description:
        "List the workspaces your owner lets you reach, with your level in each: view reads, comment also posts in its chat and on its files, " +
        "and edit also changes its Collections. " +
        "role is owner: each is your owner's own workspace. " +
        "dmChannel is your direct messages with your owner in that workspace, for dohc_read_channel and dohc_post_channel. " +
        "agent is your name as your posts show it, and the handle people mention you by, written after an @. " +
        "Pass a workspace's id as workspace to the other tools. Your owner changes this list in Settings › Agents.",
      annotations: READS,
      inputSchema: z.object({}),
    },
    async () =>
      toolResult({
        ok: true,
        agent: { name: reach.agent.name, handle: reach.agent.handle },
        workspaces: reach.workspaces.map((entry) => ({
          workspace: entry.workspaceId,
          name: entry.name,
          level: entry.level,
          role: entry.role,
          dmChannel: entry.dmChannelWireId,
        })),
      }),
  );

  server.registerTool(
    "dohc_list_groups",
    {
      description:
        "List the Groups in a workspace you can reach, each with its channel for dohc_read_channel and, where you have Comment, dohc_post_channel. " +
        "Direct messages are not listed: dohc_list_workspaces names yours. " +
        "A canvas Room is listed even while it's shared, but you can't read or post in it then.",
      annotations: READS,
      inputSchema: z.object({ workspace: workspaceArg() }),
    },
    async ({ workspace }) => {
      try {
        const listed = await answered(
          await call("groups", { workspaceId: workspace }),
          groupsSchema,
          {
            not_found:
              "dohc could not find this workspace's Groups. Use a workspace id from dohc_list_workspaces.",
            bad_request: NO_WORKSPACE,
          },
        );
        return toolResult({
          ok: true,
          workspace,
          groups: listed.groups.map((group) => ({
            channel: group.channelWireId,
            name: group.name,
            purpose: group.purpose,
          })),
        });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "dohc_list_files",
    {
      description:
        "List the current files in a workspace you can reach. Paths are relative to the workspace. truncated means it has more files than one answer lists.",
      annotations: READS,
      inputSchema: z.object({ workspace: workspaceArg() }),
    },
    async ({ workspace }) => {
      try {
        const page = await answered(await call("files", { workspaceId: workspace }), filesSchema, {
          not_found: NO_WORKSPACE,
          bad_request: NO_WORKSPACE,
        });
        return toolResult({ ok: true, workspace, files: page.files, truncated: page.truncated });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "dohc_read_file",
    {
      description:
        "Read up to 256 KiB of a current file in a workspace you can reach. Send either its path or its blobSha256 from dohc_list_files. For Room attachments use the blobSha256 from dohc_read_channel. " +
        "A path reads a file dohc_list_files left out when it was truncated. " +
        "Markdown may lag the live document. Binary files are base64 encoded.",
      annotations: READS,
      inputSchema: z
        .object({
          workspace: workspaceArg(),
          path: z
            .string()
            .min(1)
            .max(1024)
            .optional()
            .describe("The file's path relative to the workspace, as dohc_list_files lists paths."),
          blobSha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        })
        .refine(
          (value) => (value.path === undefined) !== (value.blobSha256 === undefined),
          "Send path or blobSha256, not both.",
        ),
    },
    async ({ workspace, path, blobSha256 }) => {
      try {
        if (path !== undefined) {
          const response = await call("file", { workspaceId: workspace, path });
          if (!response.ok)
            return await refused(response, {
              not_found:
                "dohc could not find a current file at this path in this workspace. Check the path with dohc_list_files.",
              bad_request: "dohc could not read this file. Check its workspace and path.",
            });
          const binary = response.headers.get("x-dohc-content-kind") === "binary";
          return settled(await boundedBytes(response, 256 * 1024, signal), binary);
        }
        const words = {
          not_found:
            "dohc could not find a current file with this blobSha256 in this workspace. Reread the Room question for an attachment, or list files again with dohc_list_files.",
          bad_request: NO_WORKSPACE,
        };
        const response = await call("blob", { workspaceId: workspace, sha256: blobSha256 });
        if (!response.ok) return await refused(response, words);
        const contentKind = response.headers.get("x-dohc-content-kind");
        const bytes = await boundedBytes(response, 256 * 1024, signal);
        if (contentKind === "text" || contentKind === "binary")
          return settled(bytes, contentKind === "binary");
        const inventory = await answered(
          await call("files", { workspaceId: workspace }),
          filesSchema,
          words,
        );
        return settled(
          bytes,
          inventory.files.some(
            (file) => file.blobSha256 === blobSha256 && file.contentKind === "binary",
          ),
        );
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "dohc_read_channel",
    {
      description:
        "In a workspace you can reach, read your DMs with your owner, a Group's channel or another channel your owner can read. dohc_wait_for_messages names the channel. Shared canvas Rooms are unavailable. " +
        "Newest first. Follow olderCursor with before even on empty pages. " +
        "For a private Room question with decisionState resolved, fetch the answer with before = resolvedByRelaySeq + 1 and limit = 1. Match resolvedByMessageId and resolvedByRelaySeq to its messageId and relaySeq in the same thread. Keep the full answer and conditions. " +
        "A reply's optional parentMessageId and parentRelaySeq can name the thread root. Fetch the parent with before = parentRelaySeq + 1 and limit = 1. Verify threadId, messageId and relaySeq. A parent can sync after its reply. " +
        "For a correction, read from the newest page even after a direct lookup. Match both parent fields to the answer and the question it resolved. Check that answer's branch. Questions elsewhere in the same thread can reuse the same labels. " +
        "Pages can omit parent fields. Before ruling out a plausible question without them, even an open one, reread it alone with before = its relaySeq + 1 and limit = 1. Verify threadId, messageId and relaySeq. " +
        "If another question sits under that answer, questions share an answer, scope remains unclear or evidence is missing, deleted or too large, ask which question and leave affected work untouched. " +
        "If only one question fits, apply the correction to that question's draft alone, including any conditions. Preserve each recorded vote and report the exact correction separately. " +
        "currentFiles may omit attachments. Order doesn't identify choices. Files can change and paths can be reused. Read files with dohc_read_file by blobSha256 only. After reading or if files are missing, reread the question with before = its relaySeq + 1 and limit = 1. Verify the same question still lists the path and digest. Leave work depending on missing or changed files untouched. " +
        UNVERIFIED_LINK,
      annotations: READS,
      inputSchema: z.object({
        workspace: workspaceArg(),
        channel: z
          .string()
          .min(1)
          .max(256)
          .describe(
            "A channel id: your dmChannel from dohc_list_workspaces, a Group's channel from dohc_list_groups, or a message's channel.",
          ),
        ...pageArgs(),
      }),
    },
    async ({ workspace, channel, before, limit }) => {
      try {
        const page = await answered(
          await call("chat", {
            workspaceId: workspace,
            channelWireId: channel,
            ...(before === undefined ? {} : { before }),
            ...(limit === undefined ? {} : { limit }),
          }),
          channelPageSchema,
          {
            not_found: "dohc could not find this channel in this workspace.",
            bad_request: "dohc could not read this channel. Check its workspace and channel id.",
          },
        );
        return toolResult({
          ok: true,
          workspace,
          channel,
          messages: page.messages,
          olderCursor: page.olderCursor,
        });
      } catch (e) {
        return failed(e);
      }
    },
  );

  // A post names one place: a channel or a file to start a thread, or a thread to reply in.
  const post = async (
    workspace: string,
    target: Record<string, string>,
    body: string,
    idempotencyKey: string,
    words: Words,
  ): Promise<CallToolResult> => {
    const response = await sentPost(() =>
      call("post", { workspaceId: workspace, body, idempotencyKey, ...target }),
    );
    if (!response) return toolResult(POST_UNCONFIRMED);
    // An answer lost after the post may hide one that landed; its key makes a retry safe.
    try {
      const { workspaceId, channelWireId, filePath, ...message } = (
        await answered(response, postedSchema, { ...words, failed: POST_UNCONFIRMED })
      ).message;
      return toolResult({
        ok: true,
        message: { ...message, workspace: workspaceId, channel: channelWireId, path: filePath },
      });
    } catch (e) {
      return failed(e, POST_UNCONFIRMED);
    }
  };

  server.registerTool(
    "dohc_post_channel",
    {
      description:
        "Post in a channel of a workspace where you have Comment: name channel to start a thread, or threadId to reply in one. " +
        "The post shows as from you, your owner's agent. You can't post in a canvas Room while it's shared.",
      annotations: POSTS,
      inputSchema: z
        .object({
          workspace: workspaceArg(),
          channel: z
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe(
              "A channel id from dohc_list_workspaces or dohc_list_groups, to start a thread in that channel.",
            ),
          threadId: z
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe(
              "A threadId from dohc_read_channel or dohc_wait_for_messages, to reply in that thread.",
            ),
          ...chatPostFields,
        })
        .refine(
          (value) => (value.channel === undefined) !== (value.threadId === undefined),
          "Send channel or threadId, not both.",
        ),
    },
    async ({ workspace, channel, threadId, body, idempotencyKey }) =>
      post(
        workspace,
        threadId === undefined ? { channelWireId: channel! } : { threadId },
        body,
        idempotencyKey,
        {
          not_found: "dohc could not find this channel or thread in this workspace.",
          bad_request:
            "dohc could not post this message. Check its channel or thread and its text, then try again.",
        },
      ),
  );

  server.registerTool(
    "dohc_delete_message",
    {
      description:
        "Delete one of your own messages in a Group or a file's Comments. This can't be undone. Its text leaves every chat view; " +
        "people see that a message was there. People who already read it may keep a copy. " +
        "You can delete only messages you posted, whatever your level.",
      annotations: REPLACES,
      inputSchema: z.object({
        workspace: workspaceArg(),
        threadId: z
          .string()
          .min(1)
          .max(MESSAGE_DELETE_ID_MAX_CHARS)
          .describe("The message's threadId, from dohc_read_channel or dohc_read_discussion."),
        messageId: z
          .string()
          .min(1)
          .max(MESSAGE_DELETE_ID_MAX_CHARS)
          .describe("The messageId of a message you posted."),
      }),
    },
    async ({ workspace, threadId, messageId }) => {
      try {
        const deleted = await answered(
          await call("delete", { workspaceId: workspace, threadId, messageId }),
          deletedSchema,
          {
            not_found:
              "dohc could not delete this message. You can delete only your own messages in a Group or a file's Comments.",
            bad_request:
              "dohc could not delete this message. Check its workspace, threadId and messageId.",
          },
        );
        return toolResult({
          ok: true,
          workspace,
          threadId: deleted.threadId,
          messageId: deleted.messageId,
          deletedAtMs: deleted.deletedAtMs,
        });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "dohc_read_discussion",
    {
      description:
        "Read the discussion on a file in a workspace you can reach, newest first: pass before=olderCursor for earlier messages. " +
        "Name path for every thread on a current file, or threadId for one thread, also on a file since deleted. " +
        "A thread's answer names the path its file has or last had. " +
        "ownerOnly is true on a shared file's message that nobody but your owner can read. " +
        UNVERIFIED_LINK,
      annotations: READS,
      inputSchema: z
        .object({
          workspace: workspaceArg(),
          path: z
            .string()
            .min(1)
            .max(1024)
            .optional()
            .describe(
              "The file's path exactly as dohc_list_files lists paths, to read every thread on it.",
            ),
          threadId: z
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe("A message's threadId, to read that thread on a file."),
          ...pageArgs(),
        })
        .refine(
          (value) => (value.path === undefined) !== (value.threadId === undefined),
          "Send path or threadId, not both.",
        ),
    },
    async ({ workspace, path, threadId, before, limit }) => {
      const paging = {
        ...(before === undefined ? {} : { before }),
        ...(limit === undefined ? {} : { limit }),
      };
      try {
        if (threadId !== undefined) {
          const page = await answered(
            await call("discussion", { workspaceId: workspace, threadId, ...paging }),
            threadPageSchema,
            {
              not_found:
                "dohc could not find this thread on a file in this workspace. Use a threadId from a message.",
              bad_request: "dohc could not read this thread. Check its workspace and threadId.",
            },
          );
          return toolResult({
            ok: true,
            workspace,
            threadId,
            path: page.filePath,
            messages: page.messages,
            olderCursor: page.olderCursor,
          });
        }
        const page = await answered(
          await call("discussion", { workspaceId: workspace, filePath: path!, ...paging }),
          pageSchema,
          {
            not_found:
              "dohc could not find this file in this workspace. Use a path from dohc_list_files.",
            bad_request: "dohc could not read this discussion. Check its workspace and path.",
          },
        );
        return toolResult({
          ok: true,
          workspace,
          path,
          messages: page.messages,
          olderCursor: page.olderCursor,
        });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "dohc_post_discussion",
    {
      description:
        "Comment on a file in a workspace where you have Comment: name path to start a thread on the file, " +
        "or threadId to reply in one, also on a file since deleted. The comment shows as from you, your owner's agent.",
      annotations: POSTS,
      inputSchema: z
        .object({
          workspace: workspaceArg(),
          path: z
            .string()
            .min(1)
            .max(1024)
            .optional()
            .describe(
              "The file's path exactly as dohc_list_files lists paths, to start a thread on it.",
            ),
          threadId: z
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe(
              "A threadId from dohc_read_discussion or dohc_wait_for_messages, to reply in that thread.",
            ),
          ...chatPostFields,
        })
        .refine(
          (value) => (value.path === undefined) !== (value.threadId === undefined),
          "Send path or threadId, not both.",
        ),
    },
    async ({ workspace, path, threadId, body, idempotencyKey }) =>
      post(
        workspace,
        threadId === undefined ? { filePath: path! } : { threadId },
        body,
        idempotencyKey,
        {
          not_found:
            "dohc could not find this file or thread in this workspace. Use a path from dohc_list_files.",
          bad_request:
            "dohc could not post this comment. Check its path or thread and its text, then try again.",
        },
      ),
  );

  // The relay's answer to a write, as the link's write tool answers it. A
  // content refusal names the file and what to fix, so its reason passes on;
  // anything this server cannot read may have committed, so it is unknown.
  const writeOutcome = async (
    response: Response,
    writeSignal: AbortSignal,
  ): Promise<CollectionWriteOutcome> => {
    const value: Record<string, unknown> =
      asRecord(await readBoundedJson(response, 16 * 1024, writeSignal).catch(() => null)) ?? {};
    await response.body?.cancel().catch(() => undefined);
    const { code, submitId, path, currentBlobSha256: current, error } = value;
    if (response.status === 200 && value.ok === true && typeof submitId === "string")
      return { ok: true, outcome: "accepted", submitId };
    if (
      response.status === 409 &&
      code === "stale" &&
      typeof path === "string" &&
      (current === null || (typeof current === "string" && SHA256.test(current)))
    ) {
      return { ok: false, outcome: "stale", path, currentBlobSha256: current };
    }
    if (response.status === 429) return { ok: false, outcome: "rate-limited" };
    if (response.status === 403 && code === "share_op_rejected" && typeof error === "string") {
      return { ok: false, outcome: "refused", reason: utf8Prefix(error, 1024) };
    }
    const known =
      typeof code === "string" && Object.hasOwn(writeRefusals, code)
        ? writeRefusals[code]
        : undefined;
    return known?.status === response.status
      ? { ok: false, outcome: "refused", reason: known.error }
      : { ok: false, outcome: "unknown" };
  };

  server.registerTool(
    COLLECTION_WRITE_TOOL,
    {
      description:
        "Change a Collection's own files, and no other file, in a workspace where you have Edit: " +
        COLLECTION_WRITE_GUIDE,
      annotations: REPLACES,
      inputSchema: z
        .object({ workspace: workspaceArg(), ...collectionWriteFields })
        .refine(fitsCollectionWrite, COLLECTION_WRITE_TOO_LARGE),
    },
    async ({ workspace, submitId, files }) => {
      // A write that runs out of time may still have committed: it is unknown,
      // answered before this request's own deadline.
      try {
        const writeSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(0, options.deadlineAtMs - Date.now() - ANSWER_RESERVE_MS)),
        ]);
        const response = await client.call(
          "collection-writes",
          { workspaceId: workspace, submitId, changes: collectionWriteChanges(files, Date.now()) },
          writeSignal,
        );
        return toolResult(await writeOutcome(response, writeSignal));
      } catch {
        return toolResult({ ok: false, outcome: "unknown" });
      }
    },
  );

  // Every level sees the live tools, as it sees the write tool: the relay refuses an open below Edit.
  if (options.live) {
    const { client: liveClient, limits } = options.live;
    const liveRefusals: Readonly<Record<string, Refused>> = {
      ...refusals,
      personal_agent_edit_needed: {
        status: 403,
        code: "edit_needed",
        error: `${reach.agent.name} needs Edit to change this workspace's documents. Its owner can change that in Settings › Agents.`,
      },
    };
    // Why the relay won't host a document is written for the agent and needs
    // its owner, so its reason and words pass. Other refusals read as this server words them.
    const liveRefused = async (response: Response, liveSignal: AbortSignal) => {
      const value = asRecord(await readBoundedJson(response, 4096, liveSignal).catch(() => null));
      await response.body?.cancel().catch(() => undefined);
      const code = value?.code,
        error = value?.error;
      if (response.status === 409 && typeof code === "string" && typeof error === "string")
        return { code: utf8Prefix(code, 64), error: utf8Prefix(error, 1024) };
      const known =
        typeof code === "string" && Object.hasOwn(liveRefusals, code)
          ? liveRefusals[code]
          : undefined;
      if (known?.status === response.status) return known;
      if (response.status === 404)
        return {
          code: "not_found",
          error:
            "dohc could not open this document live. Check the path with dohc_list_files and try again.",
        };
      if (response.status === 400) return { code: "bad_request", error: NO_WORKSPACE };
      return response.status === 429 ? RATE_LIMITED : UNAVAILABLE;
    };
    registerLiveDocumentTools(
      server,
      "Read the current live Markdown document in a workspace where you have Edit, before editing it. " +
        "Its owner must have opened it in dohc on a desktop first.",
      {
        workspace: workspaceArg(),
        // The live call answers before this request's own deadline.
        options: (workspace) => ({
          live: {
            client: liveClient,
            workspaceId: workspace,
            refused: liveRefused,
            tryAgainLater: (reason: string) =>
              reason === "personal_agent_unavailable"
                ? { code: UNAVAILABLE.code, error: UNAVAILABLE.error }
                : undefined,
          },
          limits,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(0, options.deadlineAtMs - Date.now() - ANSWER_RESERVE_MS)),
          ]),
        }),
      },
    );
  }

  // Holds until a message arrives or the wait ends, and answers before this request's own deadline.
  server.registerTool(
    "dohc_wait_for_messages",
    {
      description:
        "Wait for messages for you in every workspace you can reach. They come only from your owner: " +
        "a post in your direct messages, a mention of you, or a reply in a thread you posted in. " +
        "Each names its workspace, and its channel or, for a thread on a file, its path. " +
        "Call in a loop with the returned cursor; without a cursor, it starts from when you signed in. " +
        "It answers as soon as a message arrives, or with no messages once timeoutMs passes. more means messages remain: call again at once. " +
        "Your own posts are not returned. Nothing is marked read. Use dohc_read_channel for Room decisions, including earlier ones.",
      annotations: READS,
      inputSchema: z.object({
        cursor: z
          .string()
          .min(1)
          .max(MAX_WAIT_CURSOR_CHARS)
          .optional()
          .describe("The cursor the last call returned. Omit it to start from when you signed in."),
        timeoutMs: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_TIMEOUT_MS)
          .optional()
          .describe(
            `How long to wait, in milliseconds, at most ${String(MAX_WAIT_TIMEOUT_MS)}. The default is ${String(MAX_WAIT_TIMEOUT_MS)}.`,
          ),
      }),
    },
    async ({ cursor, timeoutMs }) => {
      const place = cursor === undefined ? undefined : decodeWaitCursor(cursor);
      if (place === null) return toolError(WAIT_CURSOR_REFUSED);
      const hold = Math.max(
        0,
        Math.min(
          timeoutMs ?? MAX_WAIT_TIMEOUT_MS,
          options.deadlineAtMs - Date.now() - ANSWER_RESERVE_MS,
        ),
      );
      try {
        const answer = await answered(
          await call("wait", {
            ...(place === undefined ? {} : { cursor: place }),
            timeoutMs: hold,
          }),
          waitAnswerSchema,
          {
            not_found: "This agent's sign-in changed while it waited. Call again.",
            bad_request: WAIT_CURSOR_REFUSED,
          },
        );
        return toolResult({
          messages: answer.messages.map((message) => ({
            workspace: message.workspaceId,
            channel: message.channelWireId,
            path: message.filePath,
            threadId: message.threadId,
            messageId: message.messageId,
            author: { kind: message.authorKind, displayName: message.authorDisplayName },
            createdAtMs: message.createdAtMs,
            text: message.body,
          })),
          cursor: encodeWaitCursor(answer.cursor),
          more: answer.more,
        });
      } catch (e) {
        return failed(e);
      }
    },
  );
  return server;
}
