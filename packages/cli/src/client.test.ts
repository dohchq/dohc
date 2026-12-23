import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendCliRequest } from "./client";
import { DohcCliError } from "./errors";
import { CLI_PROTOCOL_VERSION } from "./protocol";

const TOKEN = "a".repeat(64);
const MAY_HAVE_HAPPENED =
  "desktop app closed the connection before it answered. If you asked for a change, check whether it happened before you try again.";
const cleanupDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempStateDir(withToken = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-cli-test-"));
  cleanupDirs.push(dir);
  if (withToken) await writeFile(join(dir, "dohc-cli-token"), `${TOKEN}\n`, { mode: 0o600 });
  return dir;
}

async function describeEndpoint(stateDir: string, pipeName: string): Promise<void> {
  await writeFile(join(stateDir, "dohc-cli-endpoint"), `${pipeName}\n`);
}

// A desktop app at this state dir that takes the start of a request and never answers.
async function listen(stateDir: string, onRequest: (socket: Socket) => void): Promise<void> {
  const windows = process.platform === "win32";
  const path = windows
    ? `\\\\.\\pipe\\dohc-cli-${randomBytes(16).toString("hex")}`
    : join(stateDir, "dohc-cli.sock");
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => onRequest(socket));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  if (windows) await describeEndpoint(stateDir, path);
}

describe("sendCliRequest", () => {
  it("reads the boot token and validates a concrete success response", async () => {
    const stateDir = await tempStateDir();
    const transport = vi.fn(async () => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: {
        groups: [{ id: "ch_one", name: "One", slug: "one", kind: "group", channelWireId: "wire" }],
      },
    }));
    const result = await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "groups",
        args: { cwd: "/workspace", actor: "human" },
      },
      { stateDir, transport, platform: "linux" },
    );
    expect(result).toEqual({
      groups: [{ id: "ch_one", name: "One", slug: "one", kind: "group", channelWireId: "wire" }],
    });
    expect(transport).toHaveBeenCalledWith(
      join(stateDir, "dohc-cli.sock"),
      JSON.stringify({
        token: TOKEN,
        protocolVersion: CLI_PROTOCOL_VERSION,
        door: "cli",
        verb: "groups",
        args: { cwd: "/workspace", actor: "human" },
      }),
      // The verb's wait from responseWaitMs.
      30_000,
    );
  });

  it("sends the run's secret from DOHC_RUN_SECRET, and leaves out a malformed one", async () => {
    const stateDir = await tempStateDir();
    const lines: string[] = [];
    const transport = vi.fn(async (_endpoint: string, line: string) => {
      lines.push(line);
      return { protocolVersion: CLI_PROTOCOL_VERSION, ok: true, result: { groups: [] } };
    });
    const cases = [
      ["b".repeat(64), "b".repeat(64)],
      ["B".repeat(64), undefined],
      ["b".repeat(63), undefined],
      [undefined, undefined],
    ] as const;
    for (const [secret, sent] of cases) {
      await sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "groups",
          args: { cwd: "/workspace", actor: "agent" },
        },
        {
          stateDir,
          transport,
          platform: "linux",
          env: secret === undefined ? {} : { DOHC_RUN_SECRET: secret },
        },
      );
      expect((JSON.parse(lines.at(-1) ?? "{}") as { runSecret?: string }).runSecret).toBe(sent);
    }
  });

  it("sends an agent's secret from DOHC_AGENT_SECRET only with its agent id", async () => {
    const stateDir = await tempStateDir();
    const lines: string[] = [];
    const transport = vi.fn(async (_endpoint: string, line: string) => {
      lines.push(line);
      return { protocolVersion: CLI_PROTOCOL_VERSION, ok: true, result: { groups: [] } };
    });
    const secret = "c".repeat(64);
    const cases = [
      [{ agentId: "terminal" }, secret, secret],
      [{ agentId: "terminal" }, "C".repeat(64), undefined],
      [{ agentId: "terminal" }, undefined, undefined],
      [{}, secret, undefined],
    ] as const;
    for (const [named, given, sent] of cases) {
      await sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "groups",
          args: { cwd: "/workspace", actor: "agent", ...named },
        },
        {
          stateDir,
          transport,
          platform: "linux",
          env: given === undefined ? {} : { DOHC_AGENT_SECRET: given },
        },
      );
      const line = JSON.parse(lines.at(-1) ?? "{}") as { agentSecret?: string };
      expect(line.agentSecret).toBe(sent);
    }
  });

  it.each([
    [
      "a newer app",
      CLI_PROTOCOL_VERSION + 1,
      "this dohc CLI or MCP server is older than the running dohc app. Restart your agent's dohc MCP server, or update the CLI.",
    ],
    [
      "an older app",
      CLI_PROTOCOL_VERSION - 1,
      "the running dohc app is older than this dohc CLI or MCP server. Update or restart dohc.",
    ],
  ])(
    "reports a protocol mismatch with %s, naming the older side, before validating its response shape",
    async (_app, appVersion, older) => {
      const stateDir = await tempStateDir();
      await expect(
        sendCliRequest(
          {
            protocolVersion: CLI_PROTOCOL_VERSION,
            verb: "groups",
            args: { cwd: "/workspace", actor: "human" },
          },
          {
            stateDir,
            platform: "linux",
            transport: async () => ({
              protocolVersion: appVersion,
              status: "future-error-shape",
              detail: { restartRequired: true },
            }),
          },
        ),
      ).rejects.toThrow(`CLI/app version mismatch: ${older}`);
    },
  );

  it("maps a missing boot token to desktop-not-running", async () => {
    const stateDir = await tempStateDir(false);
    await expect(
      sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "groups",
          args: { cwd: "/workspace", actor: "human" },
        },
        { stateDir, platform: "linux" },
      ),
    ).rejects.toThrow("desktop app not running");
  });

  it("falls through a stale preferred endpoint to an active desktop endpoint", async () => {
    const home = await mkdtemp(join(tmpdir(), "dohc-cli-home-"));
    cleanupDirs.push(home);
    const configHome = join(home, "config");
    const stale = join(configHome, "dohc");
    const active = join(configHome, "@dohc", "desktop");
    await Promise.all([mkdir(stale, { recursive: true }), mkdir(active, { recursive: true })]);
    for (const dir of [stale, active]) {
      await writeFile(join(dir, "dohc-cli-token"), `${TOKEN}\n`);
      await writeFile(join(dir, "dohc-cli.sock"), "endpoint marker");
    }
    const attempted: string[] = [];
    const result = await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "groups",
        args: { cwd: "/workspace", actor: "human" },
      },
      {
        env: { XDG_CONFIG_HOME: configHome },
        homeDir: home,
        platform: "linux",
        transport: async (socketPath) => {
          attempted.push(socketPath);
          if (socketPath === join(stale, "dohc-cli.sock")) {
            throw new DohcCliError("desktop app not running");
          }
          return {
            protocolVersion: CLI_PROTOCOL_VERSION,
            ok: true,
            result: { groups: [] },
          };
        },
      },
    );
    expect(result).toEqual({ groups: [] });
    expect(attempted).toEqual([join(stale, "dohc-cli.sock"), join(active, "dohc-cli.sock")]);
  });

  it("never sends the boot token to a descriptor that does not name a dohc pipe", async () => {
    const transport = vi.fn(async () => ({
      protocolVersion: CLI_PROTOCOL_VERSION,
      ok: true,
      result: { groups: [] },
    }));
    for (const described of [
      "\\\\.\\pipe\\attacker-listener",
      "\\\\evil-host\\pipe\\dohc-cli-00112233445566778899aabbccddeeff",
      "C:\\Users\\someone\\dohc-cli.sock",
      "",
    ]) {
      const stateDir = await tempStateDir();
      await describeEndpoint(stateDir, described);
      await expect(
        sendCliRequest(
          {
            protocolVersion: CLI_PROTOCOL_VERSION,
            verb: "groups",
            args: { cwd: "C:\\workspace", actor: "human" },
          },
          { stateDir, transport, platform: "win32" },
        ),
      ).rejects.toThrow("desktop app not running");
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("says a sent change may have happened when the desktop app closes the connection before it answers", async () => {
    const stateDir = await tempStateDir();
    await listen(stateDir, (socket) => socket.end());
    await expect(
      sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "groups",
          args: { cwd: "/workspace", actor: "agent" },
        },
        { stateDir },
      ),
    ).rejects.toThrow(MAY_HAVE_HAPPENED);
  });

  it("never sends a request again to another desktop app when the first one breaks the connection", async () => {
    const home = await mkdtemp(join(tmpdir(), "dohc-cli-"));
    cleanupDirs.push(home);
    const first = join(home, "dohc");
    const second = join(home, "@dohc", "desktop");
    for (const dir of [first, second]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "dohc-cli-token"), `${TOKEN}\n`);
    }
    // Gone partway through the request, which the client sees as an error.
    await listen(first, (socket) => socket.destroy());
    const resent = vi.fn((socket: Socket) => void socket.end());
    await listen(second, resent);
    await expect(
      sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "fileWrite",
          args: {
            cwd: "/workspace",
            actor: "agent",
            requestId: "write-1",
            files: [{ path: "plan.md", contentBase64: "A".repeat(8 * 1024 * 1024) }],
          },
        },
        {
          env: { XDG_CONFIG_HOME: home, APPDATA: home },
          homeDir: home,
          platform: process.platform === "win32" ? "win32" : "linux",
        },
      ),
    ).rejects.toThrow(MAY_HAVE_HAPPENED);
    expect(resent).not.toHaveBeenCalled();
  });
});
