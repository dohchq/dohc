import { describe, expect, it, vi } from "vitest";
import { createDesktopRendererWorkspaceRetirement } from "./mainRendererWorkspaceRetirement";
import { RendererWorkspaceSessionOwner } from "./window/rendererWorkspaceSessionOwner";

import { deferred } from "./testing/deferred";
const sender = {
  id: 17,
  isDestroyed: () => false,
  once: () => sender,
};

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    engineYDoc: { retireSender: vi.fn(async () => undefined) },
    workspaceSearch: { disposeSender: vi.fn() },
    presencePolls: { disposeSender: vi.fn() },
    presenceMutations: { retireSender: vi.fn(async () => undefined) },
    onCleanupError: vi.fn(),
    ...overrides,
  };
}

describe("desktop renderer workspace retirement", () => {
  it("admits B after A's search stops while durable cleanup drains", async () => {
    const yDocDrain = deferred();
    const senderSearchDrain = deferred();
    const yDocSettled = vi.fn();
    const searchDisposed = vi.fn();
    const admissionOrder: string[] = [];
    const input = dependencies({
      engineYDoc: {
        retireSender: vi.fn(() => yDocDrain.promise.then(yDocSettled)),
      },
      workspaceSearch: {
        disposeSender: vi.fn(() =>
          senderSearchDrain.promise.then(() => {
            searchDisposed();
            admissionOrder.push("search disposed");
          }),
        ),
      },
    });
    const sessions = new RendererWorkspaceSessionOwner({
      retirement: createDesktopRendererWorkspaceRetirement(input),
    });
    const attachmentA = {
      workspaceId: "workspace-a",
      attachmentId: Symbol("workspace-a"),
    };
    const attachmentB = {
      workspaceId: "workspace-b",
      attachmentId: Symbol("workspace-b"),
    };
    await sessions.open(sender, attachmentA, "document-1");

    const openingB = sessions.open(sender, attachmentB, "document-1");
    let admitted = false;
    void openingB.then(() => {
      admitted = true;
      admissionOrder.push("B admitted");
    });
    await vi.waitFor(() =>
      expect(input.workspaceSearch.disposeSender).toHaveBeenCalledWith(sender.id),
    );

    expect(sessions.current(sender)).toBeUndefined();
    expect(admitted).toBe(false);
    senderSearchDrain.resolve();

    const sessionB = await openingB;
    expect(sessionB.isCurrent()).toBe(true);
    expect(searchDisposed).toHaveBeenCalledOnce();
    expect(admissionOrder).toEqual(["search disposed", "B admitted"]);
    expect(yDocSettled).not.toHaveBeenCalled();

    yDocDrain.resolve();
    await vi.waitFor(() => {
      expect(yDocSettled).toHaveBeenCalledOnce();
    });
  });
});
