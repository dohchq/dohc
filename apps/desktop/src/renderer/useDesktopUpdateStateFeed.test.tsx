// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import { followDesktopUpdateState } from "./useDesktopUpdateStateFeed";
import { deferred } from "../testing/deferred";

const IDLE_UPDATE: UpdateStateEvent = {
  status: "idle",
  message: "Updates have not been checked yet.",
  currentVersion: "1.2.3",
  channel: "latest",
  canCheck: true,
  canInstall: false,
};

const READY_UPDATE: UpdateStateEvent = {
  status: "ready",
  message: "Update 1.2.4 is ready. Restart dohc to install it.",
  currentVersion: "1.2.3",
  channel: "latest",
  canCheck: false,
  canInstall: true,
  version: "1.2.4",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("followDesktopUpdateState", () => {
  it("keeps a live event when the older snapshot resolves later", async () => {
    const snapshot = deferred<UpdateStateEvent>();
    let publish: ((state: UpdateStateEvent) => void) | undefined;
    const acceptState = vi.fn();
    const follower = followDesktopUpdateState(
      {
        getUpdateState: () => snapshot.promise,
        onUpdateState: (listener) => {
          publish = listener;
          return () => undefined;
        },
      },
      acceptState,
    );

    publish?.(READY_UPDATE);
    snapshot.resolve(IDLE_UPDATE);
    await snapshot.promise;

    expect(acceptState).toHaveBeenCalledOnce();
    expect(acceptState).toHaveBeenCalledWith(READY_UPDATE);
    follower.stop();
  });

  it("drops snapshot and event settlements after hook cleanup", async () => {
    const snapshot = deferred<UpdateStateEvent>();
    const acceptState = vi.fn();
    const unsubscribe = vi.fn();
    let publish: ((state: UpdateStateEvent) => void) | undefined;
    const follower = followDesktopUpdateState(
      {
        getUpdateState: () => snapshot.promise,
        onUpdateState: (listener) => {
          publish = listener;
          return unsubscribe;
        },
      },
      acceptState,
    );

    follower.stop();
    publish?.(READY_UPDATE);
    follower.acceptUpdateResult(READY_UPDATE);
    snapshot.resolve(READY_UPDATE);
    await snapshot.promise;

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(acceptState).not.toHaveBeenCalled();
  });
});
