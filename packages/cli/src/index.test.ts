import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  it("tries the next offline workspace list only when the first is missing", async () => {
    const home = await tempStateDir();
    const info = () =>
      executeCli({
        argv: ["workspace", "info", "--json"],
        cwd: home,
        env: { XDG_CONFIG_HOME: home },
        client: { platform: "linux" },
      });
    expect(JSON.parse((await info()).stdout).workspaces).toEqual([]);

    const other = join(home, "@dohc", "desktop");
    await mkdir(other, { recursive: true });
    const entry = { workspaceId: "ws-1", kind: "personal", rootPath: home };
    await writeFile(
      join(other, "dohc-workspaces.json"),
      JSON.stringify({ version: 1, workspaces: [entry] }),
    );
    expect(JSON.parse((await info()).stdout).workspaces).toEqual([{ ...entry, current: true }]);

    await mkdir(join(home, "dohc", "dohc-workspaces.json"), { recursive: true });
    expect(await info()).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: expect.stringContaining("workspace list on this computer is unreadable"),
    });
  });

  it("does not report a damaged workspace list as an empty installation", async () => {
    const stateDir = await tempStateDir();
    await writeFile(join(stateDir, "dohc-workspaces.json"), JSON.stringify({ version: 1 }));
    expect(await executeCli({ argv: ["workspace", "info"], client: { stateDir } })).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: expect.stringContaining("workspace list on this computer is unreadable"),
    });
  });

  it("forwards selected Collections with the canvas share", async () => {
    const requests: CliRequestWithoutToken[] = [];
    await executeCli({
      argv: ["share", "canvas", "Fair", "--to", "sam@dohc.test", "--collection", "notes"],
      env: {},
      request: async (request) => {
        requests.push(request);
        return { ok: false, reason: "Stopped here." };
      },
    });
    expect(requests).toMatchObject([{ args: { collections: ["notes"] } }]);
    expect(cliRequestSchema.safeParse({ token: "a".repeat(64), ...requests[0] }).success).toBe(
      true,
    );
  });

  // --workspace names the workspace on the request, never in a verb's args,
  // which the socket parses strictly.
  it("keeps --workspace out of the args of a chat retry", async () => {
    const requests: CliRequestWithoutToken[] = [];
    await executeCli({
      argv: ["chat", "retry", "th_8f", "--workspace", "ws-1"],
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
        verb: "chatRetry",
        workspaceId: "ws-1",
        args: { cwd: PROJECT, actor: "human", thread: "th_8f" },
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
