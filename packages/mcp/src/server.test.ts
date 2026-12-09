import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DohcCliError } from "@dohc/cli/errors";
import { createDohcMcpServer, parseArgs } from "./server";
import {
  disconnectLinkAgent,
  getShareCopyDetails,
  listLinkAgents,
  listLiveDocuments,
  stopLiveEditing,
  type ToolContext,
} from "./tools";

const DOCUMENT_WRITE_TOOLS = [
  "dohc_held_note_change",
  "dohc_stop_workspace_sync",
  "dohc_dataset",
  "dohc_save_kept_copy",
  // Protected copies stay on the computer that kept them.
  "dohc_restore_protected_copy",
  "dohc_discard_protected_copy",
  // Refused live edits are kept only in the original workspace.
  "dohc_save_recovery_copy",
  "dohc_retry_kept_edits",
  "dohc_stop_again",
  "dohc_delete_retained_copies",
  "dohc_publish_app",
  "dohc_write_file",
  "dohc_create_directory",
  "dohc_duplicate_file",
  "dohc_move_path",
  "dohc_delete_path",
  "dohc_create_app",
  "dohc_import_data",
  // Collection writes change the granter's records, so they sit in the
  // document tier: a shared view never sees them.
  "dohc_set_record_fields",
  "dohc_create_record",
  "dohc_edit_document",
  // A shared view keeps no automation runs, so run tools stay owner-only.
  "dohc_list_automation_runs",
  "dohc_read_automation_run",
  "dohc_retry_automation_run",
  // Only the computer that ran a request runs it again.
  "dohc_retry_chat_run",
];

const CHAT_WRITE_TOOLS = ["dohc_start_group_chat", "dohc_start_file_chat", "dohc_reply_to_chat"];
// Tools a joined workspace reaches through its share profile. The socket
// refuses them in any other share view, and the relay decides each one.
const JOINED_TOOLS = {
  view: ["dohc_members", "dohc_collection_access", "dohc_publish_app"],
  comment: [
    "dohc_members",
    "dohc_collection_access",
    "dohc_publish_app",
    "dohc_start_group_chat",
    "dohc_reply_to_chat",
    "dohc_start_file_chat",
  ],
  edit: [
    "dohc_members",
    "dohc_collection_access",
    "dohc_publish_app",
    "dohc_start_group_chat",
    "dohc_reply_to_chat",
    "dohc_start_file_chat",
    "dohc_create_document",
    "dohc_edit_document",
    "dohc_set_record_fields",
    "dohc_create_record",
    "dohc_create_group",
    "dohc_switch_automation",
  ],
} as const;

const SHARED_TOOLS = [
  "dohc_inspect_buttons",
  "dohc_press_button",
  "dohc_list_files",
  "dohc_read_file",
  "dohc_read_document",
  "dohc_search_files",
  "dohc_workspace_status",
  "dohc_query_collection",
  "dohc_read_record",
];

const roots: string[] = [];
async function workspaceRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-mcp-documents-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const connections: Array<{ client: Client; server: ReturnType<typeof createDohcMcpServer> }> = [];
afterEach(async () => {
  await Promise.all(
    connections.splice(0).map(async ({ client, server }) => {
      await client.close();
      await server.close();
    }),
  );
});

async function connectedToolNames(
  ctx: ToolContext,
  clientName = "test",
): Promise<{ names: string[]; client: Client }> {
  const server = createDohcMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  connections.push({ client, server });
  const listed = await client.listTools();
  return { names: listed.tools.map((tool) => tool.name), client };
}

it("returns a pending document edit as a successful tool result", async () => {
  const root = await workspaceRoot();
  const outcome = {
    ok: true,
    path: "n.md",
    changed: true,
    warning: "Saved locally. The shared file update is pending. Do not repeat this edit.",
  };
  const { client } = await connectedToolNames({ root, home: root, request: async () => outcome });
  const reply = await client.callTool({
    name: "dohc_edit_document",
    arguments: { path: "n.md", replacement: "After." },
  });
  expect(reply.isError).not.toBe(true);
  expect(JSON.stringify(reply)).toContain(outcome.warning);
});

it("ends an automation's run with nothing to report through the reply tool, and posts nothing", async () => {
  const root = await workspaceRoot();
  const requests: Array<{ verb: string; args: unknown }> = [];
  const { client } = await connectedToolNames({
    root,
    home: root,
    request: async (request) => {
      requests.push(request);
      return { threadId: "th_1", nothingToReport: true };
    },
  });
  const quiet = await client.callTool({
    name: "dohc_reply_to_chat",
    arguments: {
      threadId: "th_1",
      runId: "run-1",
      nothingToReport: true,
      needsDecision: false,
      attachments: [],
    },
  });
  expect(quiet.isError).not.toBe(true);
  expect(quiet.structuredContent).toEqual({
    ok: true,
    threadId: "thread-1",
    nothingToReport: true,
  });
  expect(requests).toEqual([
    {
      protocolVersion: expect.any(Number),
      door: "mcp",
      verb: "nothingToReport",
      args: { cwd: root, actor: "agent", thread: "th_1", runId: "run-1" },
    },
  ]);

  for (const message of [
    { body: "Nothing due." },
    { to: "msg_1" },
    { options: ["A"] },
    { needsDecision: true },
    { work: { status: "done" } },
  ]) {
    const refused = await client.callTool({
      name: "dohc_reply_to_chat",
      arguments: { threadId: "th_1", nothingToReport: true, ...message },
    });
    expect(refused.isError, JSON.stringify(message)).toBe(true);
  }
  const empty = await client.callTool({
    name: "dohc_reply_to_chat",
    arguments: { threadId: "th_1" },
  });
  expect(empty.isError).toBe(true);
  expect(requests).toHaveLength(1);
});

it("uses the owner socket operation for held Review, Drop, and Undo", async () => {
  const root = await workspaceRoot();
  const requests: unknown[] = [];
  const token = "a".repeat(64);
  const { client } = await connectedToolNames({
    root,
    home: root,
    request: async (request) => {
      requests.push(request);
      return {
        ok: true,
        path: "note.md",
        token,
        authors: [],
        held: request.verb === "heldNoteChange" && request.args.action !== "drop",
        historyMomentId: "history",
      };
    },
  });
  const description = (await client.listTools()).tools.find(
    (tool) => tool.name === "dohc_held_note_change",
  )!.description;
  for (const words of [
    "held-change-stale: Run review again and use its new token for drop.",
    "held-change-missing: Read the note again; there is no held change to drop.",
    "held-change-conflict: Resolve the conflict before reviewing and dropping again.",
    "held-change-undo-stale: Do not retry undo; recover the waiting text from History.",
    "held-change-shared-owner: Drop and undo are unavailable for adopted shared notes; leave the held work intact.",
  ])
    expect(description).toContain(words);
  expect(description).not.toContain("Edit anyway");
  for (const action of ["review", "drop", "undo"]) {
    const result = await client.callTool({
      name: "dohc_held_note_change",
      arguments: { path: "note.md", action, ...(action === "review" ? {} : { token }) },
    });
    expect(result.isError).not.toBe(true);
  }
  expect(requests).toMatchObject(
    ["review", "drop", "undo"].map((action) => ({
      verb: "heldNoteChange",
      door: "mcp",
      args: { cwd: root, actor: "agent", path: "note.md", action },
    })),
  );
  const missing = await client.callTool({
    name: "dohc_held_note_change",
    arguments: { path: "note.md", action: "drop" },
  });
  expect(missing.isError).toBe(true);
  expect(requests).toHaveLength(3);
});

describe("share-level tool profiles", () => {
  const base: ToolContext = { root: "/tmp/shared-view", home: "/tmp/home" };

  it("stops the owner's workspace with the handshake name as provenance", async () => {
    const requests: unknown[] = [];
    const { client } = await connectedToolNames({
      ...base,
      request: async (request) => {
        requests.push(request);
        return { ok: true, workspaceId: "workspace", workspaceSynced: false };
      },
    });
    const result = await client.callTool({ name: "dohc_stop_workspace_sync", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(requests).toMatchObject([
      { verb: "stopSync", door: "mcp", args: { cwd: base.root, actor: "agent", agent: "test" } },
    ]);
  });

  it("saves, tries again and stops again an owner's kept edits by path, refusing a path outside the workspace", async () => {
    const root = await workspaceRoot();
    const requests: unknown[] = [];
    const { client } = await connectedToolNames({
      root,
      home: base.home,
      request: async (request) => {
        requests.push(request);
        return request.verb === "stopAgain"
          ? { ok: true, path: "plan.md", keptEdits: "recovered" }
          : "incident" in request.args
            ? { ok: true, path: "plan.md" }
            : {
                ok: true,
                copyPath: null,
                packagePath: ".dohc/local/live-recovery/plan (recovered).dohc-recovery.json",
                notInNote: 0,
                folder: ".dohc/local/live-recovery",
                storedOn: "this-computer",
                keptEdits: "kept",
              };
      },
    });
    expect(
      (await client.callTool({ name: "dohc_save_recovery_copy", arguments: { path: "plan.md" } }))
        .isError,
    ).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "dohc_retry_kept_edits",
          arguments: { path: "plan.md", incident: "outbox:delivery:0" },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "dohc_stop_again",
          arguments: { path: "plan.md", incident: "release:a:0" },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "dohc_save_recovery_copy",
          arguments: { path: "../other/plan.md" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await client.callTool({
          name: "dohc_stop_again",
          arguments: { path: "../other/plan.md", incident: "release:a:0" },
        })
      ).isError,
    ).toBe(true);
    expect(requests).toEqual([
      {
        protocolVersion: expect.any(Number),
        door: "mcp",
        verb: "saveRecoveryCopy",
        args: { cwd: root, actor: "agent", path: "plan.md" },
      },
      {
        protocolVersion: expect.any(Number),
        door: "mcp",
        verb: "retryKeptEdits",
        args: { cwd: root, actor: "agent", path: "plan.md", incident: "outbox:delivery:0" },
      },
      {
        protocolVersion: expect.any(Number),
        door: "mcp",
        verb: "stopAgain",
        args: { cwd: root, actor: "agent", path: "plan.md", incident: "release:a:0" },
      },
    ]);
  });

  it("parses the --share-access flag", () => {
    expect(
      parseArgs(["--workspace", "/w", "--home", "/h", "--share-access", "comment"]),
    ).toMatchObject({
      root: "/w",
      home: "/h",
      shareAccess: "comment",
    });
    expect(parseArgs(["--workspace", "/w", "--home", "/h"])).not.toHaveProperty("shareAccess");
  });

  it("refuses an unrecognized --share-access value", () => {
    expect(() => parseArgs(["--share-access", "read-only"])).toThrow(
      '--share-access must be one of view, comment, edit. Received: "read-only".',
    );
    expect(() => parseArgs(["--share-access"])).toThrow(
      "--share-access must be one of view, comment, edit. Received: no value.",
    );
  });

  it("offers only the tools named with --tool", async () => {
    const ctx = parseArgs(["--workspace", "/w", "--home", "/h", "--tool", "dohc_reply_to_chat"]);
    expect(ctx.tools).toEqual(new Set(["dohc_reply_to_chat"]));
    expect((await connectedToolNames(ctx)).names).toEqual(["dohc_reply_to_chat"]);
    const view = parseArgs([
      "--share-access",
      "view",
      "--tool",
      "dohc_reply_to_chat",
      "--tool",
      "dohc_read_file",
    ]);
    expect((await connectedToolNames(view)).names).toEqual(["dohc_read_file"]);
  });

  it("refuses a --tool that names no dohc tool", () => {
    expect(() => parseArgs(["--tool", "dohc_reply"])).toThrow(
      '--tool must name a dohc tool, such as dohc_reply_to_chat. Received: "dohc_reply".',
    );
    expect(() => parseArgs(["--tool", "toString"])).toThrow(/Received: "toString"/u);
    expect(() => parseArgs(["--tool"])).toThrow(/Received: no value/u);
  });

  it.each(["view", "comment", "edit"] as const)(
    "offers the %s profile the read tools and only its joined-workspace tools",
    async (shareAccess) => {
      const { names } = await connectedToolNames({ ...base, shareAccess });
      const joined: readonly string[] = JOINED_TOOLS[shareAccess];
      for (const tool of [
        ...DOCUMENT_WRITE_TOOLS,
        ...CHAT_WRITE_TOOLS,
        "dohc_create_document",
        "dohc_create_group",
        "dohc_members",
        "dohc_collection_access",
        "dohc_dataset",
      ]) {
        expect(names.includes(tool), tool).toBe(joined.includes(tool));
      }
      for (const tool of SHARED_TOOLS) expect(names, tool).toContain(tool);
      const { names: view } = await connectedToolNames({ ...base, shareAccess: "view" });
      expect([...names].sort()).toEqual(
        [...view, ...joined.filter((tool) => !view.includes(tool))].sort(),
      );
    },
  );

  it("sends an Admin's Collection defaults and reads from a joined workspace to the desktop, and no other dataset action", async () => {
    const sent: Array<{ verb: string; args: unknown }> = [];
    const { client } = await connectedToolNames({
      ...base,
      shareAccess: "view",
      request: async (request) => {
        sent.push({ verb: request.verb, args: request.args });
        return { kind: "grant-updated" };
      },
    });
    const defaults = {
      view: [],
      comment: [],
      edit: ["00000000-0000-4000-8000-000000000001"],
      revision: 1,
      revisionSha256: "a".repeat(64),
    };
    const set = await client.callTool({
      name: "dohc_collection_access",
      arguments: {
        request: {
          action: "setDefaults",
          workspaceId: "ws",
          datasetPath: "tasks/dataset.json",
          defaults,
        },
      },
    });
    expect(set.structuredContent).toEqual({ kind: "grant-updated" });
    await client.callTool({
      name: "dohc_collection_access",
      arguments: {
        request: { action: "describe", workspaceId: "ws", datasetPath: "tasks/dataset.json" },
      },
    });
    const queried = await client.callTool({
      name: "dohc_collection_access",
      arguments: {
        request: {
          action: "sql",
          workspaceId: "ws",
          datasetPath: "tasks/dataset.json",
          sql: "SELECT * FROM private",
        },
      },
    });
    expect(queried.isError).toBe(true);
    expect(sent).toEqual([
      {
        verb: "dataset",
        args: expect.objectContaining({
          request: expect.objectContaining({ action: "setDefaults", defaults }),
        }),
      },
      {
        verb: "dataset",
        args: expect.objectContaining({
          request: expect.objectContaining({ action: "describe" }),
        }),
      },
    ]);
  });

  it("sends a joined workspace's Group post and Members list to the desktop, and returns its refusal as an error", async () => {
    const sent: Array<{ verb: string; args: unknown }> = [];
    const root = await workspaceRoot();
    const { client } = await connectedToolNames({
      ...base,
      root,
      shareAccess: "comment",
      request: async (request) => {
        sent.push({ verb: request.verb, args: request.args });
        if (request.verb === "members")
          return {
            status: "ready",
            view: {
              workspaceId: "owner-ws",
              workspaceName: "Trip",
              viewer: { memberId: "m-ana", role: "member" },
              memberLevel: "comment",
              inviteLink: null,
              groupRules: null,
              folderRules: null,
              people: [],
            },
          };
        if ((request.args as { group?: string }).group === "general")
          throw new DohcCliError(
            "Agents post in a joined workspace's Groups. General belongs to the owner.",
          );
        return {
          group: { id: "ch_trip", name: "Trip", slug: "trip", kind: "group" },
          threadId: "th_1",
          messageId: "msg_1",
          title: "Booked.",
        };
      },
    });
    const posted = await client.callTool({
      name: "dohc_start_group_chat",
      arguments: { group: "trip", body: "Booked." },
    });
    expect(posted.structuredContent, JSON.stringify(posted)).toMatchObject({
      ok: true,
      threadId: "thread-1",
    });
    const listed = await client.callTool({
      name: "dohc_members",
      arguments: { request: { action: "list" } },
    });
    expect(listed.isError).not.toBe(true);
    expect(listed.structuredContent).toEqual({
      status: "ready",
      view: {
        workspaceId: "owner-ws",
        workspaceName: "Trip",
        viewer: { memberId: "m-ana", role: "member" },
        memberLevel: "comment",
        inviteLink: null,
        groupRules: null,
        folderRules: null,
        people: [],
      },
    });
    const general = await client.callTool({
      name: "dohc_start_group_chat",
      arguments: { group: "general", body: "Hi" },
    });
    expect(general.isError).toBe(true);
    expect(general.structuredContent).toEqual({
      ok: false,
      reason: "Agents post in a joined workspace's Groups. General belongs to the owner.",
    });
    expect(sent).toMatchObject([
      { verb: "post", args: { cwd: root, group: "trip", body: "Booked." } },
      { verb: "members", args: { cwd: root, actor: "agent", request: { action: "list" } } },
      { verb: "post", args: { group: "general" } },
    ]);
  });

  it("returns the relay's refusal of a member's invite as an error", async () => {
    const reason = "dohc could not send the invite. Only the owner and admins can invite.";
    const { client } = await connectedToolNames({
      ...base,
      root: await workspaceRoot(),
      shareAccess: "edit",
      request: async () => {
        throw new DohcCliError(reason);
      },
    });
    const result = await client.callTool({
      name: "dohc_members",
      arguments: { request: { action: "invite", email: "bo@example.com" } },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, reason });
  });

  it("returns a page refusal below Edit as an error naming the level", async () => {
    const { client } = await connectedToolNames({
      ...base,
      root: await workspaceRoot(),
      shareAccess: "edit",
      request: async () => {
        throw new DohcCliError(
          "You have Comment access to this workspace. Adding a page needs Edit.",
        );
      },
    });
    const result = await client.callTool({
      name: "dohc_create_document",
      arguments: { path: "plans/day-1.md", markdown: "# Day 1" },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      reason: "You have Comment access to this workspace. Adding a page needs Edit.",
    });
  });

  it("registers both write tiers for a local workspace (no share level)", async () => {
    const { names } = await connectedToolNames(base);
    expect(names).not.toContain("dohc_switch_automation");
    for (const tool of [...DOCUMENT_WRITE_TOOLS, ...CHAT_WRITE_TOOLS]) {
      expect(names, tool).toContain(tool);
    }
  });

  it("refuses to invoke a document write tool a comment server never registered", async () => {
    const { client } = await connectedToolNames({ ...base, shareAccess: "comment" });
    const result = (await client.callTool({
      name: "dohc_write_file",
      arguments: { path: "docs/a.md", content: "x" },
    })) as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text ?? "").toContain("not found");
  });
});

describe("parseArgs", () => {
  it("trims explicit path arguments", () => {
    expect(parseArgs(["--workspace", " /tmp/workspace ", "--home", " /tmp/home "])).toMatchObject({
      root: "/tmp/workspace",
      home: "/tmp/home",
    });
  });

  it("rejects blank or flag-like explicit path arguments", () => {
    expect(() => parseArgs(["--workspace", " "])).toThrow(/--workspace requires/);
    expect(() => parseArgs(["--home", " "])).toThrow(/--home requires/);
    expect(() => parseArgs(["--workspace"])).toThrow(/--workspace requires/);
    expect(() => parseArgs(["--workspace", "--tool"])).toThrow(/--workspace requires/);
    expect(() => parseArgs(["--home", "--unknown"])).toThrow(/--home requires/);
    expect(parseArgs(["--workspace", "./-dash-dir", "--home", "/tmp/home"])).toMatchObject({
      root: "./-dash-dir",
      home: "/tmp/home",
    });
    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown argument "--unknown"/);
  });
});

describe("MCP tool results", () => {
  it("refuses an argument a tool does not take, and names the ones it does", async () => {
    const request = vi.fn();
    const { client, names } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request,
    });
    const refusal = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(true);
      return (result.content as { text: string }[])[0]!.text;
    };
    // `file` for `path` would otherwise list the whole workspace's history as a success.
    expect(await refusal("dohc_list_changes", { file: "notes/plan.md", limit: 5 })).toContain(
      'Unknown argument "file". This tool takes sinceMs, limit, includeFiles, path, pathPrefix.',
    );
    expect(await refusal("dohc_list_groups", { group: "general", kind: "dm" })).toContain(
      'Unknown arguments "group", "kind". This tool takes no arguments.',
    );
    for (const name of names)
      expect(await refusal(name, { notAnArgument: 1 }), name).toContain(
        'Unknown argument "notAnArgument".',
      );
    for (const [name, args] of [
      [
        "dohc_delete_retained_copies",
        { copies: [{ id: 1, revision: 1, force: true }], acceptLateWriteRisk: true },
      ],
      [
        "dohc_query_collection",
        {
          collectionPath: "tasks",
          filter: { field: "status", operator: "equals", value: "done", not: true },
        },
      ],
      [
        "dohc_query_collection",
        { collectionPath: "tasks", sort: [{ field: "status", direction: "asc", nulls: "last" }] },
      ],
    ] as const)
      expect(await refusal(name, args), name).toContain("Unrecognized key");
    expect(request).not.toHaveBeenCalled();
  });
  it("marks partial form creation as an error and preserves structured facts", async () => {
    const partial = {
      kind: "partial",
      created: ["form/frontend.js"],
      failedStage: "capture",
      reason: "capture failed",
      retry: { mode: "resume", instruction: "Try again with the same form settings and folder." },
    };
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async () => partial,
    });
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const result = await client.callTool({
      name: "dohc_dataset",
      arguments: {
        request: {
          action: "createForm",
          workspaceId: "workspace",
          datasetPath: "equipment/dataset.json",
          revision: 1,
          revisionSha256: "a".repeat(64),
          tableId: id(2),
          createOperationId: id(4),
          appRoot: "form",
          fieldIds: [id(3)],
        },
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(partial);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(partial, null, 2) }]);
  });
  it("exposes owner publication and omits unsupported actions", async () => {
    const { names } = await connectedToolNames({ root: "/workspace", home: "/home" });
    expect(names).toContain("dohc_publish_app");
    for (const name of ["build_app", "preview_app", "share", "open_in_dohc", "resolve_conflict"]) {
      expect(names).not.toContain(`dohc_${name}`);
    }
  });

  it("returns structured chat output and preserves run-link warnings", async () => {
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async (request) => {
        expect(request.verb).toBe("reply");
        expect(request.args).toMatchObject({ actor: "agent", thread: "thread-1", runId: "run-1" });
        return { threadId: "th_1", messageId: "msg_2", warning: "Run provenance pending." };
      },
    });
    const result = await client.callTool({
      name: "dohc_reply_to_chat",
      arguments: { threadId: "thread-1", body: "Done", runId: "run-1" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      ok: true,
      threadId: "thread-1",
      messageId: "message-2",
      warning: "Run provenance pending.",
    });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent, null, 2) },
    ]);
  });

  it("forwards a file path to list one file's history", async () => {
    const requests: unknown[] = [];
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async (request) => {
        requests.push(request.args);
        return { changes: [], count: 0, totalAvailable: 0, hasMore: false, cursorMs: 0 };
      },
    });
    const result = await client.callTool({
      name: "dohc_list_changes",
      arguments: { path: "notes/plan.md", limit: 5 },
    });
    expect(result.isError).not.toBe(true);
    const folderResult = await client.callTool({
      name: "dohc_list_changes",
      arguments: { pathPrefix: "apps/island", limit: 5 },
    });
    expect(folderResult.isError).not.toBe(true);
    expect(requests).toEqual([
      { cwd: "/workspace", actor: "agent", path: "notes/plan.md", limit: 5 },
      { cwd: "/workspace", actor: "agent", pathPrefix: "apps/island", limit: 5 },
    ]);
  });

  it("lists old file copies and deletes them only with the late-write risk accepted", async () => {
    const requests: { verb: string; args: unknown }[] = [];
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async (request) => {
        requests.push({ verb: request.verb, args: request.args });
        return request.verb === "retainedCopies"
          ? {
              ok: true,
              copies: [{ id: 3, revision: 10 }],
              more: false,
              total: { count: 1, bytes: 9 },
            }
          : { ok: true, deleted: 1, skipped: 0, failed: 0, remaining: { count: 0, bytes: 0 } };
      },
    });
    const listed = await client.callTool({ name: "dohc_list_retained_copies", arguments: {} });
    expect(listed.structuredContent).toEqual({
      ok: true,
      copies: [{ id: 3, revision: 10 }],
      more: false,
      total: { count: 1, bytes: 9 },
    });
    for (const acceptLateWriteRisk of [undefined, false]) {
      const refused = await client.callTool({
        name: "dohc_delete_retained_copies",
        arguments: {
          copies: [{ id: 3, revision: 10 }],
          ...(acceptLateWriteRisk === undefined ? {} : { acceptLateWriteRisk }),
        },
      });
      expect(refused.isError).toBe(true);
    }
    const deleted = await client.callTool({
      name: "dohc_delete_retained_copies",
      arguments: { copies: [{ id: 3, revision: 10 }], acceptLateWriteRisk: true },
    });
    expect(deleted.isError).not.toBe(true);
    expect(requests).toEqual([
      { verb: "retainedCopies", args: { cwd: "/workspace", actor: "agent" } },
      {
        verb: "deleteRetainedCopies",
        args: {
          cwd: "/workspace",
          actor: "agent",
          copies: [{ id: 3, revision: 10 }],
          acceptLateWriteRisk: true,
        },
      },
    ]);
  });

  it("reports authorization refusals as tool errors", async () => {
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async () => {
        throw new DohcCliError("This group is read-only.");
      },
    });
    const result = await client.callTool({
      name: "dohc_start_group_chat",
      arguments: { group: "general", body: "Hello" },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, reason: "This group is read-only." });
  });

  it.each(["view", "comment", "edit"] as const)(
    "offers shared definitions and only the %s switch permission",
    async (shareAccess) => {
      const root = await workspaceRoot(),
        requests: unknown[] = [];
      const definitions = {
        file: { status: "missing" },
        canSwitch: shareAccess === "edit",
        contentHash: null,
        sync: "accepted",
      };
      const { client, names } = await connectedToolNames({
        root,
        home: "/home",
        shareAccess,
        request: async (request) => {
          requests.push(request);
          return request.verb === "automationList"
            ? { ok: true, definitions }
            : {
                ok: true,
                result: { status: "written", contentHash: "b".repeat(64), sync: "pending" },
              };
        },
      });
      expect(names).toContain("dohc_list_automations");
      expect(names.includes("dohc_switch_automation")).toBe(shareAccess === "edit");
      const listed = await client.callTool({
        name: "dohc_list_automations",
        arguments: { collectionPath: "notes" },
      });
      expect(listed.structuredContent).toEqual({ ok: true, definitions });
      if (shareAccess === "edit") {
        const switched = await client.callTool({
          name: "dohc_switch_automation",
          arguments: {
            collectionPath: "notes",
            automation: "stamp",
            enabled: false,
            expectedContentHash: "a".repeat(64),
            reformat: true,
            submitId: "switch-1",
          },
        });
        expect(switched.structuredContent).toMatchObject({
          result: { status: "written", sync: "pending" },
        });
        expect(requests).toContainEqual(
          expect.objectContaining({
            verb: "automationSwitch",
            args: expect.objectContaining({
              automation: "stamp",
              enabled: false,
              reformat: true,
              submitId: "switch-1",
            }),
          }),
        );
      }
    },
  );

  it("reads a document through the desktop", async () => {
    const root = await workspaceRoot();
    const { client } = await connectedToolNames({
      root,
      home: "/home",
      request: async (request) => {
        expect(request).toMatchObject({
          verb: "documentRead",
          args: { cwd: root, actor: "agent", path: "notes/plan.md" },
        });
        return { ok: true, path: "notes/plan.md", markdown: "# Plan" };
      },
    });
    const result = await client.callTool({
      name: "dohc_read_document",
      arguments: { path: "notes/plan.md" },
    });
    expect(result.structuredContent).toEqual({
      ok: true,
      path: "notes/plan.md",
      markdown: "# Plan",
    });
  });

  it("names the agent from its handshake on a document edit, and invents no name", async () => {
    const root = await workspaceRoot();
    const edits: unknown[] = [];
    const request: ToolContext["request"] = async (sent) => {
      edits.push(sent.args);
      return { ok: true, path: "notes/plan.md", changed: true };
    };
    const edit = {
      path: "notes/plan.md",
      find: "Draft",
      replacement: "Final",
      requestId: "plan-1",
    };
    for (const clientName of ["claude-code", "a/b"]) {
      const { client } = await connectedToolNames({ root, home: "/home", request }, clientName);
      const result = await client.callTool({ name: "dohc_edit_document", arguments: edit });
      expect(result.structuredContent).toEqual({ ok: true, path: "notes/plan.md", changed: true });
    }
    expect(edits).toEqual([
      { cwd: root, actor: "agent", agent: "claude-code", ...edit },
      { cwd: root, actor: "agent", ...edit },
    ]);
  });

  it("creates a document under the agent name from the handshake", async () => {
    const root = await workspaceRoot();
    const sent: unknown[] = [];
    const { client } = await connectedToolNames(
      {
        root,
        home: "/home",
        request: async (request) => {
          sent.push(request);
          return { ok: true, path: "notes/new.md" };
        },
      },
      "claude-code",
    );
    const result = await client.callTool({
      name: "dohc_create_document",
      arguments: { path: "notes/new.md", markdown: "# New" },
    });
    expect(result.structuredContent).toEqual({ ok: true, path: "notes/new.md" });
    expect(sent).toMatchObject([
      {
        verb: "documentCreate",
        args: {
          cwd: root,
          actor: "agent",
          agent: "claude-code",
          path: "notes/new.md",
          markdown: "# New",
        },
      },
    ]);
  });

  it("comments on a file by starting its chat", async () => {
    const root = await workspaceRoot();
    const { client } = await connectedToolNames(
      {
        root,
        home: "/home",
        request: async (request) => {
          expect(request).toMatchObject({
            verb: "fileChatStart",
            args: {
              cwd: root,
              actor: "agent",
              agent: "claude-code",
              path: "notes/budget.md",
              title: "Food",
              body: "Is 400 enough?",
              requestId: "budget-1",
            },
          });
          return {
            ok: true,
            path: "notes/budget.md",
            threadId: "thread-1",
            messageId: "message-1",
          };
        },
      },
      "claude-code",
    );
    const result = await client.callTool({
      name: "dohc_start_file_chat",
      arguments: {
        path: "notes/budget.md",
        title: "Food",
        body: "Is 400 enough?",
        requestId: "budget-1",
      },
    });
    expect(result.structuredContent).toEqual({
      ok: true,
      path: "notes/budget.md",
      threadId: "thread-1",
      messageId: "message-1",
    });
  });

  it("sends what the client reports and the model the agent states with every chat write", async () => {
    const root = await workspaceRoot();
    const sent: unknown[] = [];
    const server = createDohcMcpServer({
      root,
      home: "/home",
      request: async (request) => {
        sent.push(request.args);
        return request.verb === "fileChatStart"
          ? { ok: true, path: "tracked.md", threadId: "thread-1", messageId: "message-1" }
          : request.verb === "post"
            ? {
                group: { id: "ch_1", name: "general", slug: "general", kind: "group" },
                threadId: "th_1",
                messageId: "msg_1",
                title: "",
              }
            : { threadId: "th_1", messageId: "msg_2" };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code", title: "Claude Code", version: "2.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    connections.push({ client, server });
    for (const [name, args] of [
      ["dohc_start_file_chat", { path: "tracked.md", title: "Food", model: "Claude Opus 5.5" }],
      ["dohc_start_group_chat", { group: "general", model: "Claude Opus 5.5" }],
      ["dohc_reply_to_chat", { threadId: "thread-1" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: { ...args, body: "On it." } });
      expect(result, JSON.stringify(result)).not.toHaveProperty("isError", true);
    }
    expect(sent).toMatchObject([
      {
        agent: "claude-code",
        reported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
      },
      { reported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" } },
      { reported: { product: "Claude Code", version: "2.1" } },
    ]);
    expect(sent.every((args) => !Object.hasOwn(args as object, "model"))).toBe(true);
    expect((sent[2] as { reported: object }).reported).not.toHaveProperty("model");

    for (const model of [" Opus\n", "﻿Opus", "\u{1F600}".repeat(40)]) {
      const refused = await client.callTool({
        name: "dohc_reply_to_chat",
        arguments: { threadId: "thread-1", body: "On it.", model },
      });
      expect(refused.isError).toBe(true);
    }
    expect(sent).toHaveLength(3);
  });

  it("passes bodies at the normalized UTF-8 limit to the server for every chat write", async () => {
    // CRLF becomes LF and trailing JS whitespace is removed before the cap.
    const body = "x".repeat(65_534) + "\r\ny\uFEFF ";
    const sent: unknown[] = [];
    const root = await workspaceRoot();
    const { client } = await connectedToolNames({
      root,
      home: "/home",
      request: async (request) => {
        if (!("body" in request.args)) throw new Error("Expected a chat write");
        sent.push(request.args.body);
        return request.verb === "fileChatStart"
          ? { ok: true, path: "tracked.md", threadId: "thread-1", messageId: "message-1" }
          : request.verb === "post"
            ? {
                group: { id: "ch_1", name: "general", slug: "general", kind: "group" },
                threadId: "th_1",
                messageId: "msg_1",
                title: "",
              }
            : { threadId: "th_1", messageId: "msg_2" };
      },
    });
    for (const [name, args] of [
      ["dohc_start_file_chat", { path: "tracked.md", title: "Limit" }],
      ["dohc_start_group_chat", { group: "general" }],
      ["dohc_reply_to_chat", { threadId: "thread-1" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: { ...args, body } });
      expect(result, JSON.stringify(result)).not.toHaveProperty("isError", true);
    }
    expect(sent).toEqual([body, body, body]);
  });

  it("turns poll options into a decision even without needsDecision", async () => {
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async (request) => {
        expect(request.args).toMatchObject({ needsDecision: true, options: ["Yes", "No"] });
        return {
          group: { id: "ch_1", name: "general", slug: "general", kind: "group" },
          threadId: "th_1",
          messageId: "msg_1",
          title: "",
        };
      },
    });
    const result = await client.callTool({
      name: "dohc_start_group_chat",
      arguments: { group: "general", body: "Ready?", options: ["Yes", "No"] },
    });
    expect(result.isError).not.toBe(true);
  });
});

it.each([
  { paused: null, failureReason: "runner failed to start", exitCode: 7 },
  { paused: "budget", failureReason: "runner failed to start", exitCode: 7 },
  { paused: null, failureReason: "no-reply", exitCode: 0 },
  { paused: "budget", failureReason: "no-reply", exitCode: 0 },
] as const)(
  "serves dispatch state through dohc_read_chat: $paused / $failureReason",
  async ({ paused, failureReason, exitCode }) => {
    const response = {
      ok: true,
      thread: { id: "thread-1", title: "Audit", createdAtMs: 1, updatedAtMs: 1 },
      messages: [],
      projection: { path: ".dohc/chats/thread-1.md", readOnly: true, text: "" },
      dispatch: { paused, lastRun: { state: "failed", failureReason, exitCode } },
    };
    const { client } = await connectedToolNames({
      root: "/workspace",
      home: "/home",
      request: async () => response,
    });
    const result = await client.callTool({
      name: "dohc_read_chat",
      arguments: { threadId: "thread-1" },
    });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
    expect(JSON.parse(content[0]!.text)).toEqual(response);
  },
);

describe("file write handshake attribution", () => {
  it.each(["Codex", "invalid/name"])("forwards %s to both Collection writes", async (name) => {
    const root = await workspaceRoot();
    const requests: unknown[] = [];
    const { client } = await connectedToolNames(
      {
        root,
        home: "/home",
        request: async (request) => {
          requests.push(request);
          return { ok: false, reason: "Test refusal" };
        },
      },
      name,
    );
    await client.callTool({
      name: "dohc_set_record_fields",
      arguments: { recordPath: "tasks/a.md", fields: { status: "done" } },
    });
    await client.callTool({
      name: "dohc_create_record",
      arguments: { collectionPath: "tasks", name: "b" },
    });
    expect(requests).toMatchObject([
      {
        verb: "collectionSetFields",
        args: { actor: "agent", agent: name === "Codex" ? name : undefined },
      },
      {
        verb: "collectionCreateRecord",
        args: { actor: "agent", agent: name === "Codex" ? name : undefined },
      },
    ]);
  });

  it.each(["Codex", "invalid/name"])("forwards the validated name from %s", async (name) => {
    const root = await workspaceRoot();
    const requests: unknown[] = [];
    const { client } = await connectedToolNames(
      {
        root,
        home: root,
        request: async (request) => {
          requests.push(request);
          return { ok: true, written: ["note.txt"] };
        },
      },
      name,
    );
    await client.callTool({
      name: "dohc_write_file",
      arguments: { path: "note.txt", content: "new" },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      verb: "fileWrite",
      args: { actor: "agent", agent: name === "Codex" ? name : undefined },
    });
  });
});

it("routes owner publication with a bearer warning and a stable link operation id", async () => {
  const operationId = "00000000-0000-4000-8000-000000000101";
  const facts = {
    kind: "linkCreated",
    shareId: "s",
    grantId: "g",
    selector: { paths: ["app"], versionId: null },
    access: "view",
    url: "https://relay.example/s/#secret",
    bearerWarning: "This URL is a bearer credential at view access, usable by anyone who holds it.",
  };
  const { client } = await connectedToolNames({
    root: "/workspace",
    home: "/home",
    request: async (request) => {
      expect(request.verb).toBe("appPublication");
      expect(request.args).toMatchObject({
        actor: "agent",
        request: {
          action: "createLink",
          workspaceId: "w",
          appRoot: "app",
          operationId,
          access: "view",
          agentLabel: "Builder",
        },
      });
      return facts;
    },
  });
  const result = await client.callTool({
    name: "dohc_publish_app",
    arguments: {
      request: {
        action: "createLink",
        workspaceId: "w",
        appRoot: "app",
        operationId,
        agentLabel: "Builder",
      },
    },
  });
  expect(result.structuredContent).toEqual(facts);
  expect(result.content).toHaveLength(1);
  expect(JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text)).toEqual(
    facts,
  );
});

it("routes the owner's Members actions with no workspace id, and refuses leave before the desktop", async () => {
  const view = { status: "refused" };
  const request = vi.fn(async (_request: { verb: string; args: unknown }) => view);
  const { client } = await connectedToolNames({ root: "/workspace", home: "/home", request });
  const result = await client.callTool({
    name: "dohc_members",
    arguments: { request: { action: "role", person: "ana@example.com", role: "admin" } },
  });
  expect(result.structuredContent).toEqual(view);
  // The CLI exits with an error for the same answer.
  expect(result.isError).toBe(true);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "members",
      args: {
        cwd: "/workspace",
        actor: "agent",
        request: { action: "role", person: "ana@example.com", role: "admin" },
      },
    }),
  );
  for (const bad of [
    { action: "leave" },
    { action: "list", workspaceId: "w" },
    { action: "invite", email: "nobody" },
  ]) {
    expect(
      await client.callTool({ name: "dohc_members", arguments: { request: bad } }),
    ).toMatchObject({ isError: true });
  }
  expect(request).toHaveBeenCalledTimes(1);
});

it("passes folder access changes and marker removal through the Members socket", async () => {
  const request = vi.fn(async (_request: { verb: string; args: unknown }) => ({ status: "done" }));
  const { client } = await connectedToolNames({ root: "/workspace", home: "/home", request });
  const folder = "Design/Private";
  const changes = [
    {
      action: "folder",
      change: { folder, members: null, people: [{ email: "sam@test", level: "view" }] },
    },
    { action: "folder", change: { folder, clear: true } },
    { action: "folderMarker", folder },
  ];
  for (const change of changes) {
    const result = await client.callTool({ name: "dohc_members", arguments: { request: change } });
    expect(result.isError).toBeUndefined();
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        verb: "members",
        args: { cwd: "/workspace", actor: "agent", request: change },
      }),
    );
  }
});

it("names the run it works for on every chat write, over a run the caller names", async () => {
  vi.stubEnv("DOHC_RUN_ID", "run_env");
  try {
    expect(parseArgs(["--workspace", "/w", "--home", "/h"])).toMatchObject({ runId: "run_env" });
  } finally {
    vi.unstubAllEnvs();
  }
  const sent: Array<{ verb: string; runId?: unknown }> = [];
  const { client } = await connectedToolNames({
    root: await workspaceRoot(),
    home: "/home",
    runId: "run_env",
    request: async (request) => {
      sent.push({ verb: request.verb, runId: (request.args as { runId?: unknown }).runId });
      return {};
    },
  });
  await client.callTool({
    name: "dohc_start_group_chat",
    arguments: { group: "general", body: "Done." },
  });
  await client.callTool({
    name: "dohc_reply_to_chat",
    arguments: { threadId: "th_1", body: "Done.", runId: "run_named" },
  });
  await client.callTool({
    name: "dohc_start_file_chat",
    arguments: {
      path: "notes/budget.md",
      title: "Food",
      body: "Is 400 enough?",
      runId: "run_named",
    },
  });
  expect(sent).toEqual([
    { verb: "post", runId: "run_env" },
    { verb: "reply", runId: "run_env" },
    { verb: "fileChatStart", runId: "run_env" },
  ]);
});

it("names the agent you run from --agent-id on every request", async () => {
  expect(parseArgs(["--workspace", "/w", "--home", "/h", "--agent-id", "terminal"])).toMatchObject({
    agentId: "terminal",
  });
  expect(parseArgs(["--workspace", "/w", "--home", "/h"])).not.toHaveProperty("agentId");
  expect(() => parseArgs(["--agent-id", "Terminal"])).toThrow(
    '--agent-id must be an agent\'s id from Settings › Agents. Received: "Terminal".',
  );
  expect(() => parseArgs(["--agent-id"])).toThrow(/Received: no value/u);
  const sent: Array<{ verb: string; agentId?: unknown }> = [];
  const { client } = await connectedToolNames({
    root: await workspaceRoot(),
    home: "/home",
    agentId: "terminal",
    request: async (request) => {
      sent.push({ verb: request.verb, agentId: (request.args as { agentId?: unknown }).agentId });
      return request.verb === "watch" ? { messages: [], cursor: "next" } : {};
    },
  });
  await client.callTool({
    name: "dohc_start_group_chat",
    arguments: { group: "general", body: "Done." },
  });
  await client.callTool({ name: "dohc_wait_for_messages", arguments: { timeoutMs: 0 } });
  expect(sent).toEqual([
    { verb: "post", agentId: "terminal" },
    { verb: "watch", agentId: "terminal" },
  ]);
});

describe("share copy profile admission", () => {
  const input = { shareId: "share", grantId: "grant" };
  const details = {
    status: "active",
    shareCode: "dohc-share:share:https://relay.test",
    browserInvitationUrl: "https://share.test/s/edit/grant",
  };
  it("advertises and calls the copy tool only for the owner profile", async () => {
    const request = vi.fn(async () => details);
    const { names, client } = await connectedToolNames({
      root: "/workspace",
      home: "/state",
      request,
    });
    expect(names).toContain("dohc_read_share_copy");
    const result = await client.callTool({ name: "dohc_read_share_copy", arguments: input });
    expect(result.structuredContent).toEqual(details);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "shareCopy",
        door: "mcp",
        args: { ...input, cwd: "/workspace", actor: "agent" },
      }),
    );
  });
  it.each(["view", "comment", "edit"] as const)(
    "refuses tools/call for a %s profile",
    async (shareAccess) => {
      const request = vi.fn(async () => details);
      const { names, client } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        shareAccess,
        request,
      });
      expect(names).not.toContain("dohc_read_share_copy");
      expect(
        await client.callTool({ name: "dohc_read_share_copy", arguments: input }),
      ).toMatchObject({ isError: true });
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each(["view", "comment", "edit"] as const)(
    "refuses direct copy reads for a %s profile",
    async (shareAccess) => {
      const request = vi.fn(async () => details);
      expect(
        await getShareCopyDetails(
          { root: "/workspace", home: "/state", shareAccess, request },
          input,
        ),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("owning workspace") });
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each(["workspaceId", "ownerUserId", "userId", "credentials", "relayUrl"])(
    "refuses caller-supplied %s before transport",
    async (key) => {
      const request = vi.fn(async () => details);
      expect(
        await getShareCopyDetails(
          { root: "/workspace", home: "/state", request },
          { ...input, [key]: "other" },
        ),
      ).toMatchObject({ ok: false });
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe("live documents profile admission", () => {
  const page = {
    ok: true,
    documents: [{ path: "plan.md", objectId: "object-plan", status: "retired", canResume: true }],
    nextCursor: null,
  };
  it("advertises and calls dohc_list_live_documents only for the owner profile, with only the cursor", async () => {
    const request = vi.fn(async () => page);
    const { names, client } = await connectedToolNames({
      root: "/workspace",
      home: "/state",
      request,
    });
    expect(names).toContain("dohc_list_live_documents");
    expect(
      (
        await client.callTool({
          name: "dohc_list_live_documents",
          arguments: { cursor: "notes/old.md" },
        })
      ).structuredContent,
    ).toEqual(page);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "liveDocuments",
        door: "mcp",
        args: { cursor: "notes/old.md", cwd: "/workspace", actor: "agent" },
      }),
    );
  });
  it.each(["view", "comment", "edit"] as const)(
    "offers neither Stop nor Resume to a %s profile",
    async (shareAccess) => {
      const request = vi.fn(async () => ({ ok: true, path: "plan.md" }));
      const { names, client } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        shareAccess,
        request,
      });
      for (const name of ["dohc_stop_live_editing", "dohc_resume_live_editing"]) {
        expect(names).not.toContain(name);
        expect(await client.callTool({ name, arguments: { path: "plan.md" } })).toMatchObject({
          isError: true,
        });
      }
      expect(
        await stopLiveEditing(
          { root: "/workspace", home: "/state", shareAccess, request },
          { path: "plan.md" },
        ),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("owning workspace") });
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each(["view", "comment", "edit"] as const)(
    "does not offer the list to a %s profile",
    async (shareAccess) => {
      const request = vi.fn(async () => page);
      const { names, client } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        shareAccess,
        request,
      });
      expect(names).not.toContain("dohc_list_live_documents");
      expect(
        await client.callTool({ name: "dohc_list_live_documents", arguments: {} }),
      ).toMatchObject({ isError: true });
      expect(
        await listLiveDocuments({ root: "/workspace", home: "/state", shareAccess, request }, {}),
      ).toMatchObject({ ok: false, reason: expect.stringContaining("owning workspace") });
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe("link agent profile admission", () => {
  const page = {
    agents: [
      {
        connectionId: "connection",
        reportedName: "Claude",
        connectedAtMs: 1,
        lastActionAtMs: null,
      },
    ],
    nextCursor: null,
  };
  const tools = [
    {
      name: "dohc_list_link_agents",
      verb: "shareAgents",
      input: { shareId: "share", grantId: "grant", cursor: "next" },
      reply: page,
      call: listLinkAgents,
    },
    {
      name: "dohc_disconnect_link_agent",
      verb: "shareDisconnect",
      input: { shareId: "share", grantId: "grant", connectionId: "connection" },
      reply: { connectionId: "connection" },
      call: disconnectLinkAgent,
    },
  ] as const;
  it.each(tools)(
    "advertises and calls $name only for the owner profile",
    async ({ name, verb, input, reply }) => {
      const request = vi.fn(async () => reply);
      const { names, client } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        request,
      });
      expect(names).toContain(name);
      expect((await client.callTool({ name, arguments: input })).structuredContent).toEqual(reply);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          verb,
          door: "mcp",
          args: { ...input, cwd: "/workspace", actor: "agent" },
        }),
      );
    },
  );
  it.each(["view", "comment", "edit"] as const)(
    "offers neither tool to a %s profile",
    async (shareAccess) => {
      const request = vi.fn(async () => page);
      const { names, client } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        shareAccess,
        request,
      });
      for (const { name, input, call } of tools) {
        expect(names).not.toContain(name);
        expect(await client.callTool({ name, arguments: input })).toMatchObject({ isError: true });
        expect(
          await call({ root: "/workspace", home: "/state", shareAccess, request }, input),
        ).toMatchObject({ ok: false, reason: expect.stringContaining("owning workspace") });
      }
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each(["workspaceId", "ownerUserId", "userId", "credentials", "relayUrl"])(
    "refuses caller-supplied %s before transport",
    async (key) => {
      const request = vi.fn(async () => page);
      for (const { input, call } of tools) {
        expect(
          await call({ root: "/workspace", home: "/state", request }, { ...input, [key]: "other" }),
        ).toMatchObject({ ok: false });
      }
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("refuses a disconnect without a connection id before transport", async () => {
    const request = vi.fn(async () => page);
    expect(
      await disconnectLinkAgent(
        { root: "/workspace", home: "/state", request },
        { shareId: "share", grantId: "grant" },
      ),
    ).toMatchObject({ ok: false });
    expect(request).not.toHaveBeenCalled();
  });
});

it("keeps an absent incoming subject as JSON null", async () => {
  const { client } = await connectedToolNames({
    root: "/tmp/links",
    home: "/tmp/home",
    request: async () => null,
  });
  const result = await client.callTool({
    name: "dohc_links_in",
    arguments: { subject: { path: "missing.md" } },
  });
  expect(result.content).toEqual([{ type: "text", text: "null" }]);
  expect(result.structuredContent).toBeUndefined();
  expect(result.isError).not.toBe(true);
});

it("adds allowLossySourceSha256 guidance when dohc_edit_document refuses a lossy note", async () => {
  const root = await mkdtemp(join(tmpdir(), "dohc-mcp-lossy-"));
  try {
    const { client } = await connectedToolNames({
      root,
      home: root,
      request: async () => ({
        ok: false,
        reason:
          "dohc can't change lossy.md without also changing parts it can't show. Edit the file directly instead.",
      }),
    });
    const result = await client.callTool({
      name: "dohc_edit_document",
      arguments: { path: "lossy.md", replacement: "updated" },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      reason: expect.stringContaining("allowLossySourceSha256"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("scopes initialize chat instructions to the chat tools the connection exposes", async () => {
  const base = { root: "/workspace", home: "/state", request: async () => ({}) };
  const owner = (await connectedToolNames(base)).client.getInstructions() ?? "";
  expect(owner).toContain("dohc_reply_to_chat");
  expect(owner).toContain("needsDecision");
  expect(owner).toContain("dohc_read_chat");
  expect(owner).toContain("dohc_wait_for_messages");
  expect(owner).not.toContain("(work)");

  const comment =
    (await connectedToolNames({ ...base, shareAccess: "comment" })).client.getInstructions() ?? "";
  expect(comment).toContain("dohc_reply_to_chat");
  expect(comment).toContain("dohc_read_chat");
  expect(comment).not.toContain("dohc_wait_for_messages");

  const replyOnly =
    (
      await connectedToolNames({ ...base, tools: new Set(["dohc_reply_to_chat"]) })
    ).client.getInstructions() ?? "";
  expect(replyOnly).toContain("dohc_reply_to_chat");
  expect(replyOnly).not.toContain("dohc_read_chat");
  expect(replyOnly).not.toContain("dohc_wait_for_messages");

  const view =
    (await connectedToolNames({ ...base, shareAccess: "view" })).client.getInstructions() ?? "";
  expect(view).not.toContain("dohc_reply_to_chat");
  expect(view).not.toContain("dohc_read_chat");
  expect(view).not.toContain("dohc_wait_for_messages");
});

it("names the Data Collection tool the connection exposes", async () => {
  const base = { root: "/workspace", home: "/state", request: async () => ({}) };
  const owner = (await connectedToolNames(base)).client.getInstructions() ?? "";
  expect(owner).toContain("approved operations: use dohc_dataset.");
  expect(owner).toContain("dohc_query_database reads a standalone .sqlite file");

  const edit =
    (await connectedToolNames({ ...base, shareAccess: "edit" })).client.getInstructions() ?? "";
  expect(edit).toContain("as a workspace Admin, use dohc_collection_access.");
  expect(edit).not.toContain("use dohc_dataset");
});
