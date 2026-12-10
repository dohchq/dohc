import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_PROTOCOL_VERSION, cliRequestSchema, type CliRequestWithoutToken } from "./protocol";
import { executeCli } from "./index";

// buildCliRequest resolves the incoming cwd, and resolve() is drive-qualified on
// Windows ("/workspace" -> "C:\workspace"), so asserting a hard-coded POSIX
// literal only ever passed on POSIX hosts. The INPUTS below stay unresolved and
// only these EXPECTATIONS are resolved -- feeding an already-resolved path in
// would make the assertion pass even if the CLI stopped resolving at all.
const WORKSPACE = resolve("/workspace");
const PROJECT = resolve("/workspace/project");

const TOKEN = "a".repeat(64);
it("stops sync through main without a caller-supplied workspace or identity", async () => {
  const request = vi.fn(async () => ({
    ok: true,
    workspaceId: "workspace",
    workspaceSynced: false,
  }));
  const result = await executeCli({
    argv: ["sync", "stop", "--json", "--as-agent", "--agent", "Claude"],
    cwd: "/workspace",
    env: {},
    request,
  });
  expect(result.exitCode).toBe(0);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "stopSync",
      args: { cwd: resolve("/workspace"), actor: "agent", agent: "Claude" },
    }),
  );
  expect(JSON.parse(result.stdout)).toMatchObject({ workspaceSynced: false });
  expect(
    (await executeCli({ argv: ["sync", "stop", "other-workspace"], env: {}, request })).exitCode,
  ).toBe(1);
});

it("stops and resumes live editing with only the caller's path", async () => {
  const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async ({ verb }) =>
    verb === "liveStop"
      ? { ok: true, path: "plan.md", keptEdits: "kept" }
      : { ok: true, path: "plan.md" },
  );
  expect(
    await executeCli({
      argv: ["document", "stop", "plan.md"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({
    exitCode: 0,
    stdout:
      "Stopped live editing for plan.md. dohc still keeps edits the server refused. Run kept-edits to check them.\n",
    stderr: "",
  });
  expect(
    (
      await executeCli({
        argv: ["document", "stop", "plan.md", "--object-id", "object-plan"],
        cwd: "/workspace",
        env: {},
        request,
      })
    ).exitCode,
  ).toBe(0);
  expect(
    await executeCli({
      argv: ["document", "resume", "plan.md"],
      cwd: "/workspace",
      env: {},
      request,
    }),
  ).toEqual({ exitCode: 0, stdout: "Resuming live editing for plan.md\n", stderr: "" });
  expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
    ["liveStop", { cwd: WORKSPACE, actor: "agent", path: "plan.md" }],
    ["liveStop", { cwd: WORKSPACE, actor: "agent", path: "plan.md", objectId: "object-plan" }],
    ["liveResume", { cwd: WORKSPACE, actor: "agent", path: "plan.md" }],
  ]);
  expect(await executeCli({ argv: ["document", "stop"], env: {}, request })).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: document stop requires a path\n",
  });
  expect(
    (await executeCli({ argv: ["document", "resume", "plan.md", "extra"], env: {}, request }))
      .exitCode,
  ).toBe(1);
});

const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-cli-index-test-"));
  cleanupDirs.push(dir);
  await writeFile(join(dir, "dohc-cli-token"), `${TOKEN}\n`, { mode: 0o600 });
  return dir;
}

const group = {
  id: "ch_general",
  name: "General",
  slug: "general",
  kind: "group" as const,
};

describe("executeCli", () => {
  it("prints stable JSON with a schemaVersion field", async () => {
    const result = await executeCli({
      argv: ["chat", "groups", "--json"],
      cwd: "/workspace",
      env: {},
      request: async () => ({ groups: [{ ...group, channelWireId: "wire" }] }),
    });
    expect(result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify({ schemaVersion: 3, groups: [{ ...group, channelWireId: "wire" }] }, null, 2)}\n`,
    });
  });

  it("preserves multiline Markdown from stdin and sends agent attribution", async () => {
    const requests: CliRequestWithoutToken[] = [];
    const report =
      '# Updated "Kyoto"\n\n- Added November packing.\n- It\'s ready. `$HOME` and $(whoami) stay literal.\n';
    const result = await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "-"],
      cwd: "/workspace/project",
      env: { DOHC_RUN_ID: "run_ambient" },
      readStdin: async () => report,
      request: async (request) => {
        requests.push(request);
        return { threadId: "th_8f2k1c", messageId: "msg_new" };
      },
    });
    expect(requests).toEqual([
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "reply",
        args: {
          cwd: PROJECT,
          actor: "agent",
          runId: "run_ambient",
          thread: "th_8f",
          attachments: [],
          needsDecision: false,
          body: report,
        },
      },
    ]);
    expect(result.stdout).toBe("replied th_8f2k1c msg_new\n");
  });

  // The server refuses a run's retry outside the run's own workspace, so the
  // run's id goes with it, and a refusal exits with its reason.

  // --workspace names the workspace on the request, never in a verb's args,
  // which the socket parses strictly.
  it.each([
    [["chat", "retry", "th_8f"], "chatRetry", { thread: "th_8f" }],
    [["links", "edges"], "linksEdges", {}],
  ] as const)("keeps --workspace out of the args of %j", async (argv, verb, fields) => {
    const requests: CliRequestWithoutToken[] = [];
    await executeCli({
      argv: [...argv, "--workspace", "ws-1"],
      cwd: "/workspace/project",
      env: {},
      request: async (request) => {
        requests.push(request);
        return { ok: false, reason: "Stopped here." };
      },
    });
    expect(requests).toEqual([
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb,
        workspaceId: "ws-1",
        args: { cwd: PROJECT, actor: "human", ...fields },
      },
    ]);
    expect(cliRequestSchema.safeParse({ token: "a".repeat(64), ...requests[0] }).success).toBe(
      true,
    );
  });

  it("names the agent with --agent on a post and a reply, and refuses a name with a slash", async () => {
    const request = vi.fn<(request: CliRequestWithoutToken) => Promise<unknown>>(async () => ({
      threadId: "th_1",
      messageId: "msg_1",
    }));
    await executeCli({
      argv: ["chat", "post", "general", "--as-agent", "--agent", "Scout", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "--agent", "Scout", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(request.mock.calls.map(([sent]) => [sent.verb, sent.args])).toEqual([
      [
        "post",
        expect.objectContaining({ actor: "agent", group: "general", body: "done", agent: "Scout" }),
      ],
      [
        "reply",
        expect.objectContaining({ actor: "agent", thread: "th_8f", body: "done", agent: "Scout" }),
      ],
    ]);
    const refused = await executeCli({
      argv: ["chat", "reply", "th_8f", "--as-agent", "--agent", "auto/run", "done"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(refused.exitCode).not.toBe(0);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["post", ["chat", "post", "general", "-"]],
    ["reply", ["chat", "reply", "th_8f", "-"]],
  ] as const)("rejects empty stdin for %s", async (_verb, argv) => {
    const request = vi.fn();
    const result = await executeCli({
      argv,
      cwd: "/workspace",
      env: {},
      readStdin: async () => " \n\t ",
      request,
    });

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: stdin body is empty\n",
    });
    expect(request).not.toHaveBeenCalled();
  });

  // The desktop gives each relay request up to 120 s and finishes it after the CLI stops waiting.
  it.each([
    {
      argv: ["share", "trip-board"],
      result: { publicationId: "a".repeat(64), slug: "trip-board" },
    },
    { argv: ["fork", "a".repeat(64), "trip-copy"], result: { personalApp: "trip-copy" } },
  ])("waits until the desktop answers member-apps $argv.0", async ({ argv, result }) => {
    const stateDir = await tempStateDir();
    const transport = vi.fn(async () => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: { ok: true, ...result },
    }));
    const run = await executeCli({
      argv: ["member-apps", ...argv],
      env: {},
      client: { stateDir, transport, platform: "linux" },
    });
    expect(run.exitCode).toBe(0);
    expect(transport).toHaveBeenCalledWith(
      join(stateDir, "dohc-cli.sock"),
      expect.any(String),
      undefined,
    );
  });

  it("passes the ambient run id through every chat write request only", async () => {
    const requests: CliRequestWithoutToken[] = [];
    const request = async (value: CliRequestWithoutToken): Promise<unknown> => {
      requests.push(value);
      if (value.verb === "post") {
        return { group, threadId: "th_new", messageId: "msg_post", title: "Run report" };
      }
      if (value.verb === "react") {
        return {
          threadId: "th_new",
          messageId: "msg_post",
          emoji: "+1",
          state: "added" as const,
        };
      }
      return { groups: [{ ...group, channelWireId: "wire" }] };
    };
    const common = {
      cwd: "/workspace",
      env: { DOHC_RUN_ID: "run_env" },
      request,
    };

    await executeCli({
      ...common,
      argv: ["chat", "post", "general", "--title", "Run report", "done"],
    });
    await executeCli({
      ...common,
      argv: ["chat", "react", "msg_post", "+1", "--as-agent"],
    });
    await executeCli({
      ...common,
      argv: ["chat", "groups"],
    });

    expect(requests.map((value) => ({ verb: value.verb, args: value.args }))).toEqual([
      {
        verb: "post",
        args: {
          cwd: WORKSPACE,
          actor: "human",
          runId: "run_env",
          group: "general",
          title: "Run report",
          attachments: [],
          needsDecision: false,
          body: "done",
        },
      },
      {
        verb: "react",
        args: {
          cwd: WORKSPACE,
          actor: "agent",
          runId: "run_env",
          message: "msg_post",
          emoji: "+1",
        },
      },
      {
        verb: "groups",
        args: { cwd: WORKSPACE, actor: "human" },
      },
    ]);
  });

  it("refuses a history list limit past the desktop's bound before sending", async () => {
    const send = vi.fn();
    expect(
      await executeCli({ argv: ["history", "list", "--limit", "501"], env: {}, request: send }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: --limit accepts at most 500\n",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns exactly one stderr line and exit 1", async () => {
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      request: async () => {
        throw new Error("dohc: not inside a dohc workspace\nextra detail");
      },
    });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: not inside a dohc workspace extra detail\n",
    });
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
  });

  it("hides response validation details", async () => {
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      request: async () => ({ groups: [{ id: 7 }] }),
    });
    expect(result.stderr).toBe("dohc: desktop app returned an invalid response\n");
  });

  it("refuses malformed desktop transport results without exposing validation details", async () => {
    const stateDir = await tempStateDir();
    const result = await executeCli({
      argv: ["chat", "groups"],
      env: {},
      client: {
        stateDir,
        platform: "linux",
        transport: async () => ({
          protocolVersion: CLI_PROTOCOL_VERSION,
          ok: true,
          result: { groups: [{ id: 7 }] },
        }),
      },
    });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: desktop app returned an invalid response\n",
    });
  });
});

it("supports --restore-batch on agent-run-plan and undo-agent-run and prints Restore batch correlationId", async () => {
  const planRequest = vi.fn(async () => ({
    agentRunId: "restore-agent-run-abc",
    agentName: null,
    planToken: "tok-batch",
    truncated: false,
    scannedChanges: 2,
    restorable: [
      {
        objectId: "obj-1",
        path: "notes/recreated.md",
        earliestMomentId: "r-1",
        latestMomentId: "r-1",
        momentCount: 1,
        action: "delete",
      },
    ],
    skipped: [],
  }));
  const planOut = await executeCli({
    argv: ["history", "agent-run-plan", "restore-agent-run-abc", "--restore-batch"],
    cwd: WORKSPACE,
    env: {},
    request: planRequest,
  });
  expect(planOut.exitCode).toBe(0);
  expect(planRequest).toHaveBeenCalledWith({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "planUndoAgentRun",
    args: {
      cwd: WORKSPACE,
      actor: "human",
      agentRunId: "restore-agent-run-abc",
      kind: "restore-batch",
    },
  });
  expect(planOut.stdout).toContain("remove restored file");
  expect(planOut.stdout).toContain("Plan token: tok-batch");

  const undoRequest = vi.fn(async () => ({
    ok: true,
    agentRunId: "restore-agent-run-abc",
    correlationId: "reverse-agent-run-undo-xyz",
    truncated: false,
    restored: [{ path: "notes/recreated.md", restored: "deleted", restoredMomentId: "r-2" }],
    skipped: [],
    failed: [],
  }));
  const undoOut = await executeCli({
    argv: ["history", "undo-agent-run", "restore-agent-run-abc", "tok-batch", "--restore-batch"],
    cwd: WORKSPACE,
    env: {},
    request: undoRequest,
  });
  expect(undoOut.exitCode).toBe(0);
  expect(undoRequest).toHaveBeenCalledWith({
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb: "undoAgentRun",
    args: {
      cwd: WORKSPACE,
      actor: "agent",
      agentRunId: "restore-agent-run-abc",
      planToken: "tok-batch",
      kind: "restore-batch",
    },
  });
  expect(undoOut.stdout).toContain("Restore batch: reverse-agent-run-undo-xyz");
});
