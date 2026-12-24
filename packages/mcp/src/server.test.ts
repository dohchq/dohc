import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DohcCliError } from "@dohc/cli/errors";
import { createDohcMcpServer, parseArgs } from "./server";
import {
  disconnectLinkAgent,
  getShareCopyDetails,
  listLinkAgents,
  changeShare,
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
// Some tools apply only to joined workspaces or only to received canvases.
// The socket checks which view is open.
const PROFILE_TOOLS = {
  view: ["dohc_collection_access", "dohc_publish_app"],
  comment: [
    "dohc_collection_access",
    "dohc_publish_app",
    "dohc_start_group_chat",
    "dohc_reply_to_chat",
    "dohc_start_file_chat",
  ],
  edit: [
    "dohc_collection_access",
    "dohc_publish_app",
    "dohc_start_group_chat",
    "dohc_reply_to_chat",
    "dohc_start_file_chat",
    "dohc_create_document",
    "dohc_edit_document",
    "dohc_write_file",
    "dohc_set_record_fields",
    "dohc_create_record",
    "dohc_create_group",
    "dohc_switch_automation",
    "dohc_update_widget",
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

it("keeps large and heavily escaped file reads on one stdio connection", async () => {
  const root = await workspaceRoot();
  const client = new Client({ name: "file-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      join(import.meta.dirname, "../bin/dohc-mcp.js"),
      "--workspace",
      root,
      "--home",
      root,
      "--tool",
      "dohc_read_file",
    ],
  });
  const path = "data.txt";
  const mib = 1024 * 1024;
  try {
    await client.connect(transport);
    for (const [source, encoding, maxBytes] of [
      [Buffer.alloc(4 * mib, 255), "base64", 10 * mib],
      [Buffer.from("\uFEFF" + "\u0001".repeat(mib - 16) + "🌍"), "utf8", undefined],
      [Buffer.from('🌍"\\\n'.repeat(600_000)), "utf8", 10 * mib],
    ] as const) {
      await writeFile(join(root, path), source);
      const sha256 = createHash("sha256").update(source).digest("hex");
      let offsetBytes = 0;
      while (offsetBytes < source.length) {
        const reply = await client.callTool({
          name: "dohc_read_file",
          arguments: { path, encoding, maxBytes, offsetBytes },
        });
        const read = reply.structuredContent as { content: string };
        expect(read).toMatchObject({ ok: true, sha256, offsetBytes, bytes: source.length });
        const chunk = Buffer.from(read.content, encoding);
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(maxBytes ?? mib);
        expect(chunk.equals(source.subarray(offsetBytes, offsetBytes + chunk.length))).toBe(true);
        offsetBytes += chunk.length;
        const truncated = offsetBytes < source.length;
        expect(read).toMatchObject({ truncated, nextOffsetBytes: truncated ? offsetBytes : null });
      }
    }
  } finally {
    await client.close();
  }
}, 30_000);

it.each(["éclair", "🌍clair"])("reads %s across the default file window", async (tail) => {
  const root = await workspaceRoot();
  const path = "text.txt";
  const prefix = "a".repeat(1024 * 1024 - 1);
  const source = prefix + tail;
  await writeFile(join(root, path), source);
  const { client } = await connectedToolNames({ root, home: root });
  const read = async (offsetBytes?: number) => {
    const reply = await client.callTool({
      name: "dohc_read_file",
      arguments: { path, offsetBytes },
    });
    expect(reply.isError).not.toBe(true);
    return reply.structuredContent as { content: string; nextOffsetBytes: number | null };
  };
  const file = {
    bytes: Buffer.byteLength(source),
    sha256: createHash("sha256").update(source).digest("hex"),
  };
  const first = await read();
  expect(first.content.slice(-1)).toBe("a");
  expect(first).toMatchObject({ ...file, truncated: true, nextOffsetBytes: prefix.length });
  const last = await read(first.nextOffsetBytes!);
  expect(last).toMatchObject({
    ...file,
    offsetBytes: prefix.length,
    truncated: false,
    nextOffsetBytes: null,
    content: tail,
  });
  expect(first.content + last.content === source).toBe(true);
});

it("uses a private request's empty directory without advertising the home or chat", async () => {
  const root = await workspaceRoot();
  const args = [
    "--workspace",
    root,
    "--private-ask",
    "home",
    "--tool",
    "dohc_read_document",
    "--tool",
    "dohc_dataset",
  ];
  vi.stubEnv("DOHC_RUN_SECRET", undefined);
  try {
    expect(() => parseArgs(args)).toThrow("no run proof");
    vi.stubEnv("DOHC_RUN_SECRET", "ask-" + "a".repeat(64));
    const request = vi.fn(async () => {
      throw Error("No desktop");
    });
    const { names, client } = await connectedToolNames({ ...parseArgs(args), request });
    expect(names.sort()).toEqual(["dohc_dataset", "dohc_read_document"]);
    expect(
      (
        await client.callTool({
          name: "dohc_dataset",
          arguments: { request: { action: "list" } },
        })
      ).isError,
    ).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    await client.callTool({ name: "dohc_read_document", arguments: { path: "a/note.md" } });
    await client.callTool({
      name: "dohc_dataset",
      arguments: { request: { action: "describe", datasetPath: "Library/shop/dataset.json" } },
    });
    expect(request.mock.calls).toMatchObject([
      [{ verb: "documentRead", args: { path: "a/note.md" } }],
      [{ verb: "dataset", args: { request: { workspaceId: "home" } } }],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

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

  it("refuses an unrecognized --share-access value", () => {
    expect(() => parseArgs(["--share-access", "read-only"])).toThrow(
      '--share-access must be one of view, comment, edit. Received: "read-only".',
    );
    expect(() => parseArgs(["--share-access"])).toThrow(
      "--share-access must be one of view, comment, edit. Received: no value.",
    );
  });

  it("starts an old config that names a retired direct message tool, with only the named tools that remain", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const retired = "dohc_send_direct_message";
      const mixed = parseArgs(["--tool", retired, "--tool", "dohc_reply_to_chat"]);
      expect(mixed.tools).toEqual(new Set(["dohc_reply_to_chat"]));
      expect(stderr).toHaveBeenCalledWith(
        `dohc-mcp: ignoring --tool ${retired}; account direct messages were removed from dohc.\n`,
      );
      expect((await connectedToolNames(mixed)).names).toEqual(["dohc_reply_to_chat"]);
      // Naming only retired tools refuses to start, never offers every tool.
      expect(() => parseArgs(["--tool", retired])).toThrow(
        "Every tool named with --tool was removed with account direct messages.",
      );
      expect(() => parseArgs(["--tool", "dohc_send_direct_messages"])).toThrow(
        "--tool must name a dohc tool",
      );
    } finally {
      stderr.mockRestore();
    }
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

  it("tells a chat agent to carry work through and ask only when blocked", async () => {
    const ctx = parseArgs(["--workspace", "/w", "--home", "/h", "--tool", "dohc_reply_to_chat"]);
    const { client } = await connectedToolNames(ctx);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("carry routine work through on sensible defaults");
    expect(instructions).toContain('Skip routine progress updates and "what next?" menus.');
    expect(instructions).toContain(
      "Set needsDecision (with options) only when blocked on a choice only the person can make",
    );
    expect(instructions).not.toContain("keep progress and questions");
  });

  // Agents that load tools on demand start with this text and the tool names only.
  it("names the tools for comments and new apps, to agents that have them", async () => {
    const introduction = async (...access: string[]) => {
      const { client } = await connectedToolNames(
        parseArgs(["--workspace", "/w", "--home", "/h", ...access]),
      );
      return client.getInstructions() ?? "";
    };
    const owner = await introduction();
    expect(owner).toContain("To leave someone a comment about a file, use dohc_start_file_chat");
    expect(owner).toContain("Start a new app with dohc_create_app.");
    const comment = await introduction("--share-access", "comment");
    expect(comment).toContain("dohc_start_file_chat");
    expect(comment).not.toContain("dohc_create_app");
    expect(await introduction("--share-access", "view")).not.toContain("dohc_start_file_chat");
  });

  it.each([
    ["an owner's agent", "dohc_place_widget", []],
    ["a view agent", "dohc_read_document", ["--share-access", "view"]],
    ["a comment agent", "dohc_start_file_chat", ["--share-access", "comment"]],
    ["an edit agent", "dohc_edit_document", ["--share-access", "edit"]],
    ["a reply-only agent", "dohc_reply_to_chat", ["--tool", "dohc_reply_to_chat"]],
  ])("introduces %s only to tools it has", async (_agent, tool, access) => {
    const { client, names } = await connectedToolNames(
      parseArgs(["--workspace", "/w", "--home", "/h", ...access]),
    );
    const introduction = client.getInstructions() ?? "";
    const named = introduction.match(/dohc_[a-z_]+/g) ?? [];
    expect(named).toContain(tool);
    expect(named.filter((name) => !names.includes(name))).toEqual([]);
    // prepareLocal is an action of dohc_publish_app, not a tool of its own.
    expect(introduction.includes("prepareLocal")).toBe(names.includes("dohc_publish_app"));
  });

  it.each(["view", "comment", "edit"] as const)(
    "offers the %s profile the read tools and only its permitted changes",
    async (shareAccess) => {
      const { names } = await connectedToolNames({ ...base, shareAccess });
      const joined: readonly string[] = PROFILE_TOOLS[shareAccess];
      for (const tool of [
        ...DOCUMENT_WRITE_TOOLS,
        ...CHAT_WRITE_TOOLS,
        "dohc_create_document",
        "dohc_create_group",
        "dohc_delete_message",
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

  it("shows the edit input and flags a refused list operation as an MCP error", async () => {
    const refusal = {
      kind: "refused",
      code: "invalid_input",
      message: "Check the fields and try again.",
    };
    const { client } = await connectedToolNames({
      ...base,
      shareAccess: "edit",
      request: async () => refusal,
    });
    const name = "dohc_collection_access";
    const tool = (await client.listTools()).tools.find((entry) => entry.name === name);
    expect.soft(JSON.stringify(tool?.inputSchema)).toContain("{ id, expectedVersion, values }");
    const result = await client.callTool({
      name,
      arguments: {
        request: {
          workspaceId: "ws",
          datasetId: "00000000-0000-4000-8000-000000000002",
          action: "invoke",
          operationId: "00000000-0000-4000-8000-000000000001",
          revision: 1,
          revisionSha256: "a".repeat(64),
          input: { recordId: "M", expectedVersion: 1, values: { draft: 18 } },
          idempotencyKey: "edit-medium",
        },
      },
    });
    expect(result.structuredContent).toEqual(refusal);
    expect(result.isError).toBe(true);
  });

  it("sends only describe and invoke by list ID from a received canvas to the desktop", async () => {
    const sent: unknown[] = [];
    const { client } = await connectedToolNames({
      ...base,
      shareAccess: "edit",
      request: async (request) => {
        sent.push(request.args);
        return { kind: "described" };
      },
    });
    const call = (request: object) =>
      client.callTool({
        name: "dohc_collection_access",
        arguments: {
          request: { workspaceId: "ws", ...request },
        },
      });
    const datasetId = "00000000-0000-4000-8000-000000000002";
    const datasetPath = "tasks/dataset.json";
    await call({ action: "describe", datasetId });
    for (const refused of [
      { action: "describe", datasetPath },
      { action: "sql", datasetPath, sql: "SELECT * FROM private" },
      {
        action: "setGrant",
        datasetPath,
        grantId: "grant-1",
        grant: {
          revision: 1,
          revisionSha256: "a".repeat(64),
          operationIds: ["00000000-0000-4000-8000-000000000001"],
          discover: true,
        },
      },
    ])
      expect((await call(refused)).isError, refused.action).toBe(true);
    expect(sent).toEqual([
      expect.objectContaining({ request: expect.objectContaining({ action: "describe" }) }),
    ]);
  });

  it("maps each browser tool to one browser action and returns a page picture as an image", async () => {
    const sent: unknown[] = [];
    const data = Buffer.from("jpeg bytes").toString("base64");
    const page = {
      placementId: "card",
      viewId: "view",
      canvasId: "canvas",
      url: "https://shop.example/",
      title: "Shop",
      loading: false,
      profile: "default",
      failed: null,
      crashed: false,
      control: { owner: "agent", ownedByCaller: true, generation: 1 },
      authPromptPending: false,
    };
    const { names, client } = await connectedToolNames({
      ...base,
      request: async (request) => {
        sent.push(request.args);
        const { action } = (request.args as { request: { action: string } }).request;
        return action === "snapshot"
          ? {
              action,
              ...page,
              nodes: [{ role: "button", name: "Buy", ref: "g1s1:e1", depth: 0 }],
              truncated: false,
              diagnostics: { console: [], network: [] },
              screenshot: { mimeType: "image/jpeg", data },
              untrusted: true,
            }
          : { action, ...page };
      },
    });
    expect(names.filter((name) => name.startsWith("dohc_browser_")).sort()).toEqual(
      ["act", "close", "navigate", "open", "snapshot", "status", "wait"].map(
        (action) => `dohc_browser_${action}`,
      ),
    );
    const snapshot = (await client.callTool({
      name: "dohc_browser_snapshot",
      arguments: { placementId: "card", screenshot: true },
    })) as {
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
      structuredContent: object;
    };
    expect(sent.at(-1)).toMatchObject({
      request: { action: "snapshot", placementId: "card", screenshot: true },
    });
    expect(snapshot.content).toEqual([
      { type: "text", text: expect.not.stringContaining(data) },
      { type: "image", data, mimeType: "image/jpeg" },
    ]);
    expect(snapshot.structuredContent).toMatchObject({ untrusted: true, url: page.url });
    expect(snapshot.structuredContent).not.toHaveProperty("screenshot");
    const acted = await client.callTool({
      name: "dohc_browser_act",
      arguments: { placementId: "card", act: { kind: "click", ref: "g1s1:e1" } },
    });
    expect(acted.content).toHaveLength(1);
    expect(sent.at(-1)).toMatchObject({
      request: { action: "act", placementId: "card", act: { kind: "click", ref: "g1s1:e1" } },
    });
    // The canvas and the agent come from the run, never from the call.
    const named = await client.callTool({
      name: "dohc_browser_status",
      arguments: { canvasId: "other" },
    });
    expect(named.isError).toBe(true);
    const reopenWithProfile = await client.callTool({
      name: "dohc_browser_open",
      arguments: { url: "https://shop.example/", placementId: "card", profile: "incognito" },
    });
    expect(reopenWithProfile.structuredContent).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/Omit profile when reopening/u),
    });
    expect(sent).toHaveLength(2);
    for (const shared of ["view", "comment", "edit"] as const) {
      const { names: offered } = await connectedToolNames({ ...base, shareAccess: shared });
      expect(offered.filter((name) => name.startsWith("dohc_browser_"))).toEqual([]);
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
      'Unknown argument "file". This tool takes sinceMs, limit, includeFiles, path, pathPrefix, before.',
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
});

describe("share tools", () => {
  const tools = [
    {
      name: "dohc_share_canvas",
      verb: "shareCanvas",
      input: {
        canvas: "Shop",
        to: "sam@example.com",
        lists: [{ datasetId: "stock" }],
        collections: ["Work/Leads"],
      },
      sent: {
        canvas: "Shop",
        to: "sam@example.com",
        level: "view",
        lists: [{ datasetId: "stock" }],
        collections: ["Work/Leads"],
      },
    },
    {
      name: "dohc_set_share_level",
      verb: "shareLevel",
      input: { shareId: "share", grantId: "grant", level: "edit" },
      sent: { shareId: "share", grantId: "grant", level: "edit" },
    },
    {
      name: "dohc_end_share",
      verb: "shareEnd",
      input: { shareId: "share", grantId: "grant" },
      sent: { shareId: "share", grantId: "grant" },
    },
  ] as const;

  it("sends each tool's verb through the CLI with only what the caller names, and returns its answer", async () => {
    const results: Record<string, object> = {
      shareCanvas: {
        canvas: { folder: "canvas-1", title: "Shop" },
        shareId: "share",
        grantId: "grant",
        access: "view",
        browserInvitationUrl: "https://share.test/i/grant",
        invitationEmail: "limit",
        invitationEmailLimit: { limit: 20, windowHours: 24, sent: 20 },
        collections: [{ path: "Work/Leads", records: 12 }],
        pausedWebhooks: [{ name: "Orders", collectionPath: "canvas-1/orders" }],
      },
      shareLevel: { grantId: "grant", access: "edit", status: "active" },
      shareEnd: { grantId: "grant", access: "edit", status: "revoked" },
    };
    const request = vi.fn(async ({ verb }: { verb: string }) => results[verb]);
    const { names, client } = await connectedToolNames({
      root: "/workspace",
      home: "/state",
      request,
    });
    for (const { name, verb, input, sent } of tools) {
      expect(names).toContain(name);
      const called = await client.callTool({ name, arguments: input });
      expect(called, JSON.stringify(called)).not.toMatchObject({ isError: true });
      expect(called.structuredContent).toEqual(results[verb]);
      expect(request).toHaveBeenLastCalledWith(
        expect.objectContaining({ verb, args: expect.objectContaining(sent) }),
      );
    }
    // A check the server couldn't make comes back as said.
    results.shareCanvas = {
      ...results.shareCanvas,
      pausedWebhooks: undefined,
      webhooksUnchecked: true,
    };
    const unchecked = await client.callTool({
      name: "dohc_share_canvas",
      arguments: tools[0].input,
    });
    expect(unchecked.structuredContent).toMatchObject({ webhooksUnchecked: true });
  });

  it.each(["view", "comment", "edit"] as const)(
    "offers none to a %s profile",
    async (shareAccess) => {
      const request = vi.fn();
      const { names } = await connectedToolNames({
        root: "/workspace",
        home: "/state",
        shareAccess,
        request,
      });
      for (const { name, verb, input } of tools) {
        expect(names).not.toContain(name);
        expect(
          await changeShare(
            { root: "/workspace", home: "/state", shareAccess, request },
            verb,
            input,
          ),
        ).toMatchObject({ ok: false, reason: "Open the original workspace to change its shares." });
      }
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["canvasFolder", "channelWireId", "subjectName", "workspaceId", "recipientUserId"])(
    "refuses caller-supplied %s before transport",
    async (key) => {
      const request = vi.fn();
      for (const { verb, input } of tools)
        expect(
          await changeShare({ root: "/workspace", home: "/state", request }, verb, {
            ...input,
            [key]: "x",
          }),
        ).toMatchObject({ ok: false });
      expect(request).not.toHaveBeenCalled();
    },
  );
});
