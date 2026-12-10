// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceTrustAnswer } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { useWorkspaceTrust } from "./useWorkspaceTrust";

const reads = new Map<string, ReturnType<typeof deferred<WorkspaceTrustAnswer>>>();
const listeners = new Set<(event: WorkspaceTrustAnswer) => void>();
const bridgeMock = {
  readWorkspaceTrust: vi.fn(({ workspaceId }: { workspaceId: string }) => {
    const read = deferred<WorkspaceTrustAnswer>();
    reads.set(workspaceId, read);
    return read.promise;
  }),
  requestWorkspaceTrust: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: true,
  })),
  restrictWorkspace: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: false,
  })),
  onWorkspaceTrustChanged: vi.fn((listener: (event: WorkspaceTrustAnswer) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }),
};

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridgeMock);
});
afterEach(() => {
  cleanup();
  reads.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useWorkspaceTrust", () => {
  it("never shows a slow answer for workspace A once the window shows workspace B", async () => {
    const hook = renderHook(({ id }) => useWorkspaceTrust(id, true), { initialProps: { id: "a" } });
    hook.rerender({ id: "b" });
    await act(async () => {
      reads.get("a")!.resolve({ workspaceId: "a", trusted: true });
    });
    expect(hook.result.current.trusted).toBeNull();
    await act(async () => {
      reads.get("b")!.resolve({ workspaceId: "b", trusted: false });
    });
    expect(hook.result.current.trusted).toBe(false);
  });

  it("drops a slow Trust workspace reply for A once the window shows B, and is not busy for B", async () => {
    const reply = deferred<WorkspaceTrustAnswer>();
    bridgeMock.requestWorkspaceTrust.mockImplementationOnce(() => reply.promise);
    const hook = renderHook(({ id }) => useWorkspaceTrust(id, true), { initialProps: { id: "a" } });
    await act(async () => {
      reads.get("a")!.resolve({ workspaceId: "a", trusted: false });
    });
    let asked!: Promise<boolean>;
    act(() => {
      asked = hook.result.current.requestTrust();
    });
    expect(hook.result.current.asking).toBe(true);
    hook.rerender({ id: "b" });
    expect(hook.result.current.asking).toBe(false);
    await act(async () => {
      reads.get("b")!.resolve({ workspaceId: "b", trusted: false });
    });
    await act(async () => {
      reply.resolve({ workspaceId: "a", trusted: true });
      await asked;
    });
    expect(hook.result.current.trusted).toBe(false);
    expect(hook.result.current.asking).toBe(false);
  });

  it("reports a failed read with a way to read again", async () => {
    const onReadError = vi.fn();
    const hook = renderHook(() => useWorkspaceTrust("a", true, onReadError));
    await act(async () => {
      reads.get("a")!.reject(new Error("busy"));
    });
    expect(hook.result.current).toMatchObject({ trusted: null, readFailed: true });
    expect(onReadError).toHaveBeenCalledWith(expect.any(Error), expect.any(Function));
    act(() => {
      onReadError.mock.calls[0]![1]();
    });
    await act(async () => {
      reads.get("a")!.resolve({ workspaceId: "a", trusted: true });
    });
    expect(hook.result.current).toMatchObject({ trusted: true, readFailed: false });
  });

  it("reads nothing while disabled, as for a shared view", () => {
    const hook = renderHook(() => useWorkspaceTrust("a", false));
    expect(bridgeMock.readWorkspaceTrust).not.toHaveBeenCalled();
    expect(hook.result.current.trusted).toBeNull();
  });
});
