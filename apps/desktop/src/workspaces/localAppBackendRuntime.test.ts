import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { utilityProcess } from "electron";
import { createDesktopAppRuntimeLauncher } from "./localAppBackendRuntime";

function fixture(closeAfterReply: boolean) {
  const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
  const fork = vi.fn(() => child);
  const onMessage = vi.fn(),
    onError = vi.fn(),
    onExit = vi.fn();
  const launch = createDesktopAppRuntimeLauncher(
    { fork } as unknown as Pick<typeof utilityProcess, "fork">,
    closeAfterReply,
  );
  const handle = launch({
    entryPath: "C:/runtime/worker.mjs",
    cwd: "C:/workspace/private-worker",
    env: {},
    onMessage,
    onError,
    onExit,
  });
  return { child, fork, handle, onMessage, onError, onExit };
}

describe("desktop app runtime lifetimes", () => {
  it("keeps cancellation effective when the process has not spawned yet", () => {
    const f = fixture(false);
    f.handle.kill();
    f.child.emit("spawn");
    expect(f.child.kill).toHaveBeenCalledTimes(2);
    f.child.emit("error", new Error("private runtime detail"));
    expect(f.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "The app operation process failed." }),
    );
  });
});
