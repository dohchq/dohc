import { describe, expect, it, vi } from "vitest";
import { createShareHandoffIpcHandlers, sendShareHandoffStatus } from "./shareHandoffIpc";
import { shareHandoffOperations } from "./shareOperations";
import { registerOperations } from "./operationTable";
import type { ShareHandoffStatus } from "./bridgeContract";

function harness() {
  type Event = { trusted: boolean; window?: string };
  const handlers = new Map<string, (event: Event, payload: unknown) => Promise<unknown>>();
  const coordinator = {
    status: vi.fn<() => ShareHandoffStatus>(() => ({
      status: "waiting-for-acceptance",
      statusId: "current",
      email: "member@example.test",
    })),
    accept: vi.fn(),
    retry: vi.fn(),
    dismiss: vi.fn(),
  };
  registerOperations(
    {
      handle: (channel, handler) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, handler);
      },
      assertTrustedSender: (event: Event) => {
        if (!event.trusted) throw new Error("untrusted");
      },
      withActiveWorkspace: vi.fn(async () => {
        throw new Error("Unexpected workspace operation.");
      }),
    },
    shareHandoffOperations,
    createShareHandoffIpcHandlers({
      shareHandoffRedemption: coordinator,
      takesHandoff: (event: Event) => event.window === "landing",
    }),
  );
  const invoke = (channel: string, trusted: boolean, payload?: unknown, window = "landing") =>
    handlers.get(channel)!({ trusted, window }, payload);
  return { handlers, coordinator, invoke };
}

describe("registered share handoff handlers", () => {
  it("registers the original sequence and gates every action before parsing", async () => {
    const h = harness();
    expect([...h.handlers.keys()]).toEqual([
      shareHandoffOperations.getShareHandoffStatus.channel,
      shareHandoffOperations.acceptShareHandoff.channel,
      shareHandoffOperations.retryShareHandoff.channel,
      shareHandoffOperations.dismissShareHandoff.channel,
    ]);
    for (const channel of h.handlers.keys())
      await expect(h.invoke(channel, false, null)).rejects.toThrow("untrusted");
    for (const method of Object.values(h.coordinator)) expect(method).not.toHaveBeenCalled();
  });

  it("shows a handoff only in the window the link landed in", async () => {
    const h = harness();
    expect(
      await h.invoke(
        shareHandoffOperations.getShareHandoffStatus.channel,
        true,
        undefined,
        "other",
      ),
    ).toEqual({ status: "idle" });
    const sent: Array<[string, ShareHandoffStatus]> = [];
    const done: ShareHandoffStatus = { status: "done", statusId: "current", shareId: "share-1" };
    sendShareHandoffStatus({
      windows: ["first", "landing", "manager"],
      takesHandoff: (window) => window === "landing",
      status: done,
      send: (window, status) => sent.push([window, status]),
    });
    expect(sent).toEqual([
      ["first", { status: "idle" }],
      ["landing", done],
      ["manager", { status: "idle" }],
    ]);
  });
});
