import { describe, expect, it, vi } from "vitest";
import type { Event } from "@dohc/workspace-engine-client";
import {
  bridgeNoAtomicPlacement,
  CAPTURE_NO_ATOMIC_PLACEMENT_EVENT,
  bridgeCaptureEventsToRenderer,
  COLLECTIONS_PROJECTED_EVENT,
  CAPTURE_INITIAL_SETTLED_EVENT,
  CAPTURE_MOMENT_RECORDED_EVENT,
  onWorkspaceCaptureSettled,
} from "./captureActivityBridge";

function captureEvent(name: string, payload: Event["payload"] = null): Event {
  return { seq: 1, sessionGeneration: 1, name, payload };
}

function momentPayload(workspaceId: string, paths: string[]): Event["payload"] {
  return {
    workspaceId,
    appliedCount: paths.length,
    notOwnedCount: 0,
    paths,
  };
}

function fakeDaemon(): {
  daemon: { onEvent(handler: (event: Event) => void): () => void };
  emit: (event: Event) => void;
  handlerCount: () => number;
} {
  const handlers = new Set<(event: Event) => void>();
  return {
    daemon: {
      onEvent(handler) {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    },
    emit: (event) => {
      for (const handler of handlers) handler(event);
    },
    handlerCount: () => handlers.size,
  };
}

describe("onWorkspaceCaptureSettled", () => {
  it("passes one workspace's announced paths, and null when an announcement may concern it without listing them", () => {
    const { daemon, emit, handlerCount } = fakeDaemon();
    const seen: Array<readonly string[] | null> = [];
    const unsubscribe = onWorkspaceCaptureSettled(daemon, "ws-a", (paths) => {
      seen.push(paths);
    });

    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-a", ["tasks/two.md"])));
    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-b", ["tasks/two.md"])));
    emit(captureEvent("automation.claimed", momentPayload("ws-a", ["tasks/two.md"])));
    emit(
      captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, {
        workspaceId: "ws-a",
        appliedCount: 40,
        notOwnedCount: 0,
        paths: ["tasks/one.md"],
      }),
    );
    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, { paths: ["tasks/two.md"] }));

    expect(seen).toEqual([["tasks/two.md"], null, null]);
    unsubscribe();
    expect(handlerCount()).toBe(0);
  });
});

it("refreshes projections and first reads without replaying capture moments", () => {
  vi.useFakeTimers();
  const { daemon, emit, handlerCount } = fakeDaemon();
  const notify = vi.fn();
  const unsubscribe = bridgeCaptureEventsToRenderer(daemon, notify);
  try {
    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-a", ["ignored.md"])));
    emit(
      captureEvent(COLLECTIONS_PROJECTED_EVENT, {
        workspaceId: "ws-a",
        projectedCount: 1,
        paths: ["orders.md"],
      }),
    );
    emit(captureEvent(CAPTURE_INITIAL_SETTLED_EVENT, { workspaceId: "ws-b" }));
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(notify.mock.calls).toEqual([
      [{ workspaceId: "ws-a", paths: ["orders.md"] }],
      [{ workspaceId: "ws-b" }],
    ]);
    emit(captureEvent(CAPTURE_INITIAL_SETTLED_EVENT, { workspaceId: "ws-b" }));
    emit(captureEvent(CAPTURE_INITIAL_SETTLED_EVENT));
    vi.advanceTimersByTime(100);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith();
  } finally {
    unsubscribe();
    vi.useRealTimers();
  }
  expect(handlerCount()).toBe(0);
});

it("reports the workspace named by a placement notice without needing paths", () => {
  const { daemon, emit } = fakeDaemon();
  const note = vi.fn();
  const unsubscribe = bridgeNoAtomicPlacement(daemon, note);
  emit(captureEvent(CAPTURE_NO_ATOMIC_PLACEMENT_EVENT));
  emit(captureEvent(CAPTURE_NO_ATOMIC_PLACEMENT_EVENT, { workspaceId: "ws-a" }));
  unsubscribe();
  expect(note.mock.calls).toEqual([["ws-a"]]);
});
