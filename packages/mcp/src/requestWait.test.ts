import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  deleteWorkspacePath,
  FILE_DELETE_UNAVAILABLE_REASON,
  requestDeclaredTool,
  switchVersion,
  type ToolContext,
} from "./tools";

const transport = vi.hoisted(() => ({
  socket: undefined as undefined | EventEmitter,
  setTimeout: vi.fn(),
}));
vi.mock("node:net", () => ({
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), {
      setEncoding: vi.fn(),
      setTimeout: transport.setTimeout,
      destroy: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
    });
    transport.socket = socket;
    return socket;
  },
}));

// MCP tools wait as long as the CLI command for the same verb, and say how long.
it.each([
  {
    tool: "dohc_links_edges",
    call: (ctx: ToolContext) => requestDeclaredTool(ctx, "dohc_links_edges", {}),
    timeoutMs: 30_000,
    reason:
      "desktop app did not respond within 30 seconds. If you asked for a change, check whether it happened before you try again.",
  },
  {
    tool: "dohc_switch_version",
    call: (ctx: ToolContext) => switchVersion(ctx, { version: "Draft" }),
    timeoutMs: 90_000,
    reason:
      "desktop app did not respond within 90 seconds. The version change may still be finishing. Run dohc version list or dohc version conflicts before you try again.",
  },
])("bounds $tool by the CLI's wait and names it", async ({ call, timeoutMs, reason }) => {
  const result = await answerless(call, (socket) => {
    expect(transport.setTimeout).toHaveBeenCalledWith(timeoutMs);
    socket.emit("connect");
    socket.emit("timeout");
  });
  expect(result).toEqual({ ok: false, reason });
});

const deletePlan = (ctx: ToolContext) => deleteWorkspacePath(ctx, { path: "plan.md" });

it.each(["end", "error"])(
  "says a sent delete may have happened when the connection drops with %s",
  async (event) => {
    const result = await answerless(deletePlan, (socket) => {
      socket.emit("connect");
      socket.emit(event);
    });
    expect(result).toEqual({
      ok: false,
      reason:
        "desktop app closed the connection before it answered. If you asked for a change, check whether it happened before you try again.",
    });
  },
);

it("says dohc is not running when it never connects", async () => {
  const result = await answerless(deletePlan, (socket) => socket.emit("error"));
  expect(result).toEqual({ ok: false, reason: FILE_DELETE_UNAVAILABLE_REASON });
});

// Makes one call whose app never answers; `drop` plays what the socket does instead.
async function answerless(
  call: (ctx: ToolContext) => Promise<unknown>,
  drop: (socket: EventEmitter) => void,
): Promise<unknown> {
  const home = await mkdtemp(join(tmpdir(), "dohc-mcp-wait-"));
  transport.socket = undefined;
  transport.setTimeout.mockClear();
  try {
    await writeFile(join(home, "dohc-cli-token"), "a".repeat(64));
    // The endpoint as a unix socket and as a Windows pipe, so either platform finds it.
    await writeFile(join(home, "dohc-cli.sock"), "endpoint marker");
    await writeFile(join(home, "dohc-cli-endpoint"), `\\\\.\\pipe\\dohc-cli-${"b".repeat(32)}`);
    const pending = call({ root: home, home });
    await vi.waitFor(() => expect(transport.socket?.listenerCount("timeout")).toBe(1));
    drop(transport.socket!);
    return await pending;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
