import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@dohc/workspace-engine-client";
import {
  CAPTURE_MOMENT_RECORDED_EVENT,
  bridgeCaptureEventsToRenderer,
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

describe("bridgeCaptureEventsToRenderer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a burst per workspace into one scoped notification each", () => {
    const { daemon, emit } = fakeDaemon();
    const notify = vi.fn();
    bridgeCaptureEventsToRenderer(daemon, notify, 100);

    for (let i = 0; i < 3; i += 1) {
      emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-a", [`a-${i}.md`])));
    }
    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-b", ["b.md"])));
    vi.advanceTimersByTime(100);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      paths: ["a-0.md", "a-1.md", "a-2.md"],
    });
    expect(notify).toHaveBeenCalledWith({ workspaceId: "ws-b", paths: ["b.md"] });

    emit(captureEvent(CAPTURE_MOMENT_RECORDED_EVENT, momentPayload("ws-a", ["a.md"])));
    vi.advanceTimersByTime(100);
    expect(notify).toHaveBeenCalledTimes(3);
  });
});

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
