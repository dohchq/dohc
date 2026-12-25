import { describe, expect, it } from "vitest";
import type { JsonValue } from "../protocol";
import { VersionedLiveAdapter } from "../versioned/versionedLiveAdapter";

const REFERENCE = "A".repeat(42) + "_";

function adapter(result: JsonValue) {
  const requests: { method: string; params: unknown; workspace: unknown }[] = [];
  const live = new VersionedLiveAdapter(
    {
      close() {},
      async sendRequest(request) {
        requests.push({
          method: request.method,
          params: request.params,
          workspace: request.workspace,
        });
        return { id: request.id, result };
      },
    },
    "ws",
    { workspaceId: "ws" },
  );
  return { live, requests };
}

describe("work references", () => {
  it("makes a reference for a target in the adapter's workspace", async () => {
    const { live, requests } = adapter({ reference: REFERENCE, created: true });
    const target = { kind: "file", path: "notes/plan.md" } as const;
    expect(await live.makeWorkReference({ workspaceId: "ws", target })).toEqual({
      reference: REFERENCE,
      created: true,
    });
    expect(requests).toEqual([
      { method: "workReferences.make", params: { target }, workspace: "ws" },
    ]);
    await expect(live.makeWorkReference({ workspaceId: "foreign", target })).rejects.toThrow();
    await expect(
      live.makeWorkReference({ workspaceId: "ws", target, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  it("resolves a reference to its target, state, and current path", async () => {
    const found = {
      status: "found",
      reference: REFERENCE,
      target: { kind: "message", messageId: "m", threadId: "t", channelId: null },
      state: "deleted",
      createdAtMs: 5,
      registration: "pending",
    };
    const { live, requests } = adapter(found);
    expect(await live.resolveWorkReference({ workspaceId: "ws", reference: REFERENCE })).toEqual(
      found,
    );
    expect(requests.map((request) => [request.method, request.params])).toEqual([
      ["workReferences.resolve", { reference: REFERENCE }],
    ]);
    await expect(
      live.resolveWorkReference({ workspaceId: "ws", reference: "B".repeat(43) }),
    ).rejects.toThrow("different reference");
    expect(
      await adapter({ status: "unknown" }).live.resolveWorkReference({
        workspaceId: "ws",
        reference: "x",
      }),
    ).toEqual({ status: "unknown" });
  });
});
