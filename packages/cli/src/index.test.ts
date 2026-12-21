import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLI_PROTOCOL_VERSION,
  cliRequestSchema,
  UNREADABLE_CLI_RESULT,
  type CliRequestWithoutToken,
} from "./protocol";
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
      argv: ["chat", "react", "msg_post", "+1", "--as-agent", "--agent", "Helper"],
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
          agent: "Helper",
        },
      },
      {
        verb: "groups",
        args: { cwd: WORKSPACE, actor: "human" },
      },
    ]);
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
      stderr: `dohc: ${UNREADABLE_CLI_RESULT}\n`,
    });
  });

  it("says the app did it and to restart when a newer app's answer can't be read", async () => {
    const stateDir = await tempStateDir();
    const result = await executeCli({
      argv: ["share", "canvas", "Fair", "--to", "sam@dohc.test"],
      env: {},
      client: {
        stateDir,
        platform: "linux",
        transport: async () => ({
          protocolVersion: CLI_PROTOCOL_VERSION,
          ok: true,
          result: {
            canvas: { folder: "canvas-1", title: "Fair" },
            shareId: "share-1",
            grantId: "grant-1",
            access: "view",
            fieldFromANewerApp: "x",
          },
        }),
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("The dohc app did this");
    expect(result.stderr).toContain("Restart your agent's dohc MCP server, or update the CLI");
  });
});
