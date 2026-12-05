import { describe, expect, it, vi } from "vitest";
import { createIdleLiveHostingRelease } from "./idleLiveHosting";

const workspace = { workspaceId: "workspace-1", rootPath: "C:/workspace" };

function release(options: { synced?: boolean; status?: string; retire?: () => Promise<unknown> }) {
  const calls: string[] = [];
  const onError = vi.fn();
  const run = createIdleLiveHostingRelease({
    synced: () => options.synced ?? true,
    objectIdFor: async (_workspace, path) => (path === "notes/a.md" ? "object-a" : null),
    retire:
      options.retire ??
      (async (workspaceId, objectId) => {
        calls.push(`retire ${workspaceId} ${objectId}`);
        return { ok: true, status: options.status ?? "retired" };
      }),
    ownerPassed: async (workspaceId, signal) => {
      expect(signal.aborted).toBe(false);
      calls.push(`passed ${workspaceId}`);
    },
    onError,
  });
  return { run, calls, onError };
}

describe("idle live hosting release", () => {
  it("retires the note's idle hosting on the server, then waits for this computer to let go of it", async () => {
    const r = release({});
    await expect(r.run(workspace, "notes/a.md")).resolves.toBe(true);
    expect(r.calls).toEqual(["retire workspace-1 object-a", "passed workspace-1"]);
  });

  it("does not ask the server about a workspace that does not sync", async () => {
    const r = release({ synced: false });
    await expect(r.run(workspace, "notes/a.md")).resolves.toBe(false);
    expect(r.calls).toEqual([]);
  });

  it.each(["active", "unsettled"])(
    "stops without waiting when the server answers %s",
    async (status) => {
      const r = release({ status });
      await expect(r.run(workspace, "notes/a.md")).resolves.toBe(false);
      expect(r.calls).toEqual(["retire workspace-1 object-a"]);
    },
  );

  it("stops and reports when the server cannot be reached", async () => {
    const unreachable = new TypeError("fetch failed");
    const r = release({ retire: () => Promise.reject(unreachable) });
    await expect(r.run(workspace, "notes/a.md")).resolves.toBe(false);
    expect(r.calls).toEqual([]);
    expect(r.onError).toHaveBeenCalledExactlyOnceWith(unreachable);
  });

  it("does not ask the server about a file the engine does not track", async () => {
    const r = release({});
    await expect(r.run(workspace, "notes/untracked.md")).resolves.toBe(false);
    expect(r.calls).toEqual([]);
  });
});
