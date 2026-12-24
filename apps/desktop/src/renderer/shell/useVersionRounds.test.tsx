// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  JoinVersionRoundsPayload,
  VersionRoundAnswerPayload,
  VersionRoundMessage,
} from "../../ipc/bridgeContract";
import { useVersionRounds } from "./useVersionRounds";

const listeners = new Set<(message: VersionRoundMessage) => void>();
const bridge = {
  onVersionRound: vi.fn((listener: (message: VersionRoundMessage) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }),
  answerVersionRound: vi.fn(async (_payload: VersionRoundAnswerPayload) => undefined),
  joinVersionRounds: vi.fn(async (_payload: JoinVersionRoundsPayload) => undefined),
};
const hear = (message: VersionRoundMessage) =>
  act(() => {
    for (const listener of listeners) listener(message);
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  listeners.clear();
  bridge.answerVersionRound.mockClear();
  window.dohcDesktop = bridge as unknown as typeof window.dohcDesktop;
});
afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

it("saves the open edits before answering ready, and moves to the version the change left active", async () => {
  const release = vi.fn();
  const saving = deferred<() => void>();
  const begin = vi.fn(() => saving.promise);
  const changed = vi.fn();
  renderHook(() => useVersionRounds("workspace", begin, changed));
  hear({ kind: "begin", roundId: 1, workspaceId: "workspace" });
  expect(begin).toHaveBeenCalledOnce();
  expect(bridge.answerVersionRound).not.toHaveBeenCalled();
  await act(async () => {
    saving.resolve(release);
  });
  expect(bridge.answerVersionRound).toHaveBeenCalledWith({ roundId: 1, ready: true });
  expect(release).not.toHaveBeenCalled();
  hear({ kind: "end", roundId: 1, changed: true, activeVersionId: "draft" });
  expect(changed).toHaveBeenCalledWith("draft");
  expect(release).toHaveBeenCalledOnce();
});

it("refuses with the reason its edits could not be saved", async () => {
  const begin = vi.fn(async (): Promise<() => void> => {
    throw new Error("A Collection write failed. Try again.");
  });
  renderHook(() => useVersionRounds("workspace", begin, vi.fn()));
  hear({ kind: "begin", roundId: 2, workspaceId: "workspace" });
  await waitFor(() =>
    expect(bridge.answerVersionRound).toHaveBeenCalledWith({
      roundId: 2,
      ready: false,
      reason: "A Collection write failed. Try again.",
    }),
  );
});

it("is asked only while it shows the workspace", () => {
  bridge.joinVersionRounds.mockImplementation(async () => {
    // Main asks as soon as the window joins, so it must already be listening.
    expect(listeners.size).toBe(1);
    return undefined;
  });
  bridge.joinVersionRounds.mockClear();
  const { unmount } = renderHook(() => useVersionRounds("workspace", vi.fn(), vi.fn()));
  expect(bridge.joinVersionRounds).toHaveBeenLastCalledWith({ workspaceId: "workspace" });
  bridge.joinVersionRounds.mockResolvedValue(undefined);
  unmount();
  expect(bridge.joinVersionRounds).toHaveBeenLastCalledWith({ workspaceId: null });
});
