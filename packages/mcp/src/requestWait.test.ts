import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deleteWorkspacePath } from "./tools";

const transport = vi.hoisted(() => ({
  socket: undefined as undefined | EventEmitter,
}));
vi.mock("node:net", () => ({
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), {
      setEncoding: vi.fn(),
      setTimeout: vi.fn(),
      destroy: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
    });
    transport.socket = socket;
    return socket;
  },
}));

it("says a sent delete may have happened when the connection ends", async () => {
  const home = await mkdtemp(join(tmpdir(), "dohc-mcp-wait-"));
  try {
    await writeFile(join(home, "dohc-cli-token"), "a".repeat(64));
    // The endpoint as a unix socket and as a Windows pipe, so either platform finds it.
    await writeFile(join(home, "dohc-cli.sock"), "endpoint marker");
    await writeFile(join(home, "dohc-cli-endpoint"), `\\\\.\\pipe\\dohc-cli-${"b".repeat(32)}`);
    const pending = deleteWorkspacePath({ root: home, home }, { path: "plan.md" });
    await vi.waitFor(() => expect(transport.socket?.listenerCount("timeout")).toBe(1));
    transport.socket!.emit("connect");
    transport.socket!.emit("end");
    const result = await pending;
    expect(result).toEqual({
      ok: false,
      reason:
        "desktop app closed the connection before it answered. If you asked for a change, check whether it happened before you try again.",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
