import { connectInMemory } from "./testTransport";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseArgs } from "./server";
import { type ToolContext } from "./tools";

const roots: string[] = [];
async function workspaceRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-mcp-documents-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function connectedToolNames(ctx: ToolContext, clientName = "test") {
  const { client, close } = await connectInMemory(ctx, clientName, "0.0.0");
  onTestFinished(close);
  const listed = await client.listTools();
  return { names: listed.tools.map((tool) => tool.name), client };
}

it("reads a split emoji across the default file window", async () => {
  const tail = "🌍clair";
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

describe("share-level tool profiles", () => {
  const base: ToolContext = { root: "/tmp/shared-view", home: "/tmp/home" };

  it("refuses an unrecognized --share-access value", () => {
    expect(() => parseArgs(["--share-access", "read-only"])).toThrow(
      '--share-access must be one of view, comment, edit. Received: "read-only".',
    );
    expect(() => parseArgs(["--share-access"])).toThrow(
      "--share-access must be one of view, comment, edit. Received: no value.",
    );
  });

  it("starts an old config that names a retired tool, with only the named tools that remain", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const retired = "dohc_create_version";
      const mixed = parseArgs(["--tool", retired, "--tool", "dohc_reply_to_chat"]);
      expect(mixed.tools).toEqual(new Set(["dohc_reply_to_chat"]));
      expect(stderr).toHaveBeenCalledWith(
        `dohc-mcp: ignoring --tool ${retired}; dohc_create_private_copy replaced it.\n`,
      );
      expect((await connectedToolNames(mixed)).names).toEqual(["dohc_reply_to_chat"]);
      // Naming only retired tools refuses to start, never offers every tool.
      expect(() => parseArgs(["--tool", retired])).toThrow(
        "Every tool named with --tool was removed from dohc.",
      );
      expect(() => parseArgs(["--tool", "dohc_send_direct_messages"])).toThrow(
        "--tool must name a dohc tool",
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("reads a relative --workspace from its own folder, not the desktop's", () => {
    expect(parseArgs(["--workspace", "."]).root).toBe(process.cwd());
  });

  it.each([undefined, "view", "comment", "edit"] as const)(
    "keeps the introduction within advertised tools at %s access",
    async (shareAccess) => {
      const { names, client } = await connectedToolNames({ root: "/w", home: "/h", shareAccess });
      const instructions = client.getInstructions()!;
      for (const tool of instructions.match(/dohc_[a-z_]+/g) ?? []) expect(names).toContain(tool);
      const lookup = instructions.split("\n").find((line) => line.includes("dohc_links_work"));
      expect(lookup).toContain("@[work:REF]");
      expect(instructions).toContain("resolvedByMessageId");
      if (shareAccess) {
        expect(lookup).toMatch(/granted list/i);
        expect(instructions).toContain("received canvas");
        expect(instructions).not.toMatch(/verifyFrontend|prepareLocal|dohc_place_widget|occupied/);
        expect(instructions.includes("bounds only")).toBe(shareAccess === "edit");
      } else {
        expect(lookup).toContain("open: null");
        expect(lookup).toContain("exact path");
        expect(instructions).toContain("dohc_place_widget");
        expect(instructions).toMatch(/bounds.*occupied/);
        expect(instructions).toContain("dohc_update_widget");
        expect(instructions).toContain("verifyFrontend");
      }
    },
  );

  it("leaves decisions and polling out of a desktop automation's reply-only session", async () => {
    const { client } = await connectedToolNames({
      root: "/w",
      home: "/h",
      runId: "run_wake",
      tools: new Set(["dohc_reply_to_chat"]),
    });
    expect(client.getInstructions()).toContain("dohc_reply_to_chat");
    expect(client.getInstructions()).not.toMatch(
      /needsDecision|dohc_wait|dohc_read|guide|canvas|app/i,
    );
  });

  it.each([
    ["dohc_publish_app", "verifyFrontend"],
    ["dohc_write_file", "preserve intervening edits"],
    ["dohc_read_drawing", "dohc_read_drawing"],
    ["dohc_create_document", "dohc://guides/skill"],
    ["dohc_links_work", "open: null"],
  ])("keeps relevant guidance for %s alone", async (tool, expected) => {
    const { client } = await connectedToolNames(parseArgs(["--tool", tool]));
    const instructions = client.getInstructions()!;
    expect(instructions).toContain(expected);
    expect(new Set(instructions.match(/dohc_[a-z_]+/g))).toEqual(new Set([tool]));
  });

  it("offers only the tools named with --tool", async () => {
    const ctx = parseArgs(["--workspace", "/w", "--home", "/h", "--tool", "dohc_reply_to_chat"]);
    const { names, client } = await connectedToolNames(ctx);
    expect(names).toEqual(["dohc_reply_to_chat"]);
    expect(client.getInstructions()).toContain("dohc_reply_to_chat");
    expect(client.getInstructions()).not.toMatch(/dohc_read_chat|dohc_wait_for_messages/);
    expect(client.getInstructions()).not.toMatch(/app|Collection|approve|publish|canvas|guides/i);
    const view = parseArgs([
      "--share-access",
      "view",
      "--tool",
      "dohc_reply_to_chat",
      "--tool",
      "dohc_read_file",
    ]);
    const read = await connectedToolNames(view);
    expect(read.names).toEqual(["dohc_read_file"]);
    expect(read.client.getInstructions()).not.toMatch(
      /approve|publish|needsDecision|create|edit /i,
    );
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

it("guides a fresh reader through a revised choice in a reply that answers two polls", async () => {
  const threadId = "thread-design";
  const poll = {
    threadId,
    authorKind: "agent" as const,
    authorDisplayName: "Agent",
    body: "Which cover layout?",
    attachments: [{ pathHint: "A.png" }, { pathHint: "B.png" }],
    needsDecision: true,
    decisionState: "resolved" as const,
    options: ["A", "B"],
    chosenOption: "A",
    resolvedByMessageId: "message-answer",
  };
  const reply = {
    threadId,
    authorKind: "human" as const,
    authorDisplayName: "Sam",
    needsDecision: false,
    attachments: [],
  };
  const answer = "1. A\n   Keep the newer photos\n\n2. B\n   Use the original photos";
  const history = {
    ok: true,
    thread: { id: threadId, title: "Design", createdAtMs: 1, updatedAtMs: 6 },
    dispatch: { paused: null, lastRun: null },
    messages: [
      {
        ...poll,
        id: "message-original",
        createdAtMs: 1,
        chosenOption: "B",
        resolvedByMessageId: "message-first",
      },
      { ...reply, id: "message-first", authorDisplayName: "Lee", body: "B", createdAtMs: 2 },
      { ...poll, id: "message-cover", body: "Revise the front cover?", createdAtMs: 3 },
      { ...poll, id: "message-back", body: "Back cover?", chosenOption: "B", createdAtMs: 4 },
      { ...reply, id: "message-answer", body: answer, createdAtMs: 5 },
      {
        ...reply,
        id: "message-later",
        parentMessageId: "message-cover",
        body: "Is B still on file?",
        createdAtMs: 6,
      },
    ],
    projection: { path: ".dohc/chats/thread-design.md", readOnly: true, text: "Read messages." },
  } satisfies CliResultByVerb["chat"];
  const { client } = await connectedToolNames({
    root: "/w",
    home: "/h",
    tools: new Set(["dohc_read_chat"]),
    request: async ({ verb, args }) => {
      expect(verb).toBe("chat");
      expect(args).toMatchObject({ threadId });
      return history;
    },
  });
  const result = await client.callTool({ name: "dohc_read_chat", arguments: { threadId } });
  expect(result.structuredContent).toEqual(history);
  expect(result.content).toEqual([
    { type: "text", text: expect.stringContaining(JSON.stringify(answer)) },
  ]);
  expect(client.getInstructions()).toContain("resolvedByMessageId");
  expect(client.getInstructions()).toContain("each condition with its own question");
  expect(client.getInstructions()).toContain("later decision revises");
  expect(client.getInstructions()).not.toContain("dohc_reply_to_chat");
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
