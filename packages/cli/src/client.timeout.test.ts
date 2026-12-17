import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION } from "./protocol";

const transport = vi.hoisted(() => ({
  socket: undefined as undefined | EventEmitter,
  setTimeout: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock("node:net", () => ({
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), {
      setEncoding: vi.fn(),
      setTimeout: transport.setTimeout,
      destroy: transport.destroy,
      write: vi.fn(),
      end: vi.fn(),
    });
    transport.socket = socket;
    return socket;
  },
}));

it.each([
  {
    argv: ["chat", "groups"],
    timeoutMs: 30_000,
    stderr:
      "dohc: desktop app did not respond within 30 seconds. If you asked for a change, check whether it happened before you try again.\n",
  },
  // A paced refresh waits for the next roster check, up to a minute away.
  {
    argv: ["access", "refresh"],
    timeoutMs: 90_000,
    stderr:
      "dohc: desktop app did not respond within 90 seconds. If you asked for a change, check whether it happened before you try again.\n",
  },
  {
    argv: ["history", "undo", "dohc-operation:11111111-1111-4111-8111-111111111111"],
    timeoutMs: 90_000,
    stderr:
      "dohc: desktop app did not respond within 90 seconds. Undo may still be finishing. Run the same command again to get its result.\n",
  },
  // The windows may take 30 s to save before the change runs.
  {
    argv: ["version", "switch", "Draft"],
    timeoutMs: 90_000,
    stderr:
      "dohc: desktop app did not respond within 90 seconds. The version change may still be finishing. Run dohc version list or dohc version conflicts before you try again.\n",
  },
])(
  "reports a socket deadline accurately ($argv.0 $argv.1)",
  async ({ argv, timeoutMs, stderr }) => {
    const stateDir = await mkdtemp(join(tmpdir(), "dohc-cli-timeout-"));
    transport.socket = undefined;
    transport.setTimeout.mockClear();
    transport.destroy.mockClear();
    try {
      await writeFile(join(stateDir, "dohc-cli-token"), "a".repeat(64));
      await writeFile(join(stateDir, "dohc-cli.sock"), "endpoint marker");
      const pending = executeCli({ argv, env: {}, client: { stateDir, platform: "linux" } });
      await vi.waitFor(() => expect(transport.socket?.listenerCount("timeout")).toBe(1));
      expect(transport.setTimeout).toHaveBeenCalledWith(timeoutMs);
      transport.socket!.emit("connect");
      transport.socket!.emit("timeout");
      expect(await pending).toEqual({ exitCode: 1, stdout: "", stderr });
      expect(transport.destroy).toHaveBeenCalledOnce();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  },
);

// The desktop gives a Member app relay request up to 120 s and does not stop
// when the CLI gives up, so the CLI waits for its answer.
it("waits for the desktop's answer to a Member app share", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "dohc-cli-timeout-"));
  transport.socket = undefined;
  transport.setTimeout.mockClear();
  try {
    await writeFile(join(stateDir, "dohc-cli-token"), "a".repeat(64));
    await writeFile(join(stateDir, "dohc-cli.sock"), "endpoint marker");
    const pending = executeCli({
      argv: ["member-apps", "share", "trip-board"],
      env: {},
      client: { stateDir, platform: "linux" },
    });
    await vi.waitFor(() => expect(transport.socket?.listenerCount("data")).toBe(1));
    expect(transport.setTimeout).not.toHaveBeenCalled();
    transport.socket!.emit("connect");
    const result = { ok: true, publicationId: "b".repeat(64), slug: "trip-board" };
    transport.socket!.emit(
      "data",
      `${JSON.stringify({ protocolVersion: CLI_PROTOCOL_VERSION, ok: true, result })}\n`,
    );
    expect(await pending).toMatchObject({ exitCode: 0, stderr: "" });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
