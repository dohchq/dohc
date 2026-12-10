// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CheckSharedViewAccessResult, DohcDesktopBridge } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { resetAutomationButtonsForTests } from "../collections/useAutomationButtons";
import { type SharedViewPulled, useSharedViewAccess } from "./useSharedViewAccess";

const check = vi.fn<DohcDesktopBridge["checkSharedViewAccess"]>();
let visible = true;
const verified = vi.fn();
const pull = vi.fn<() => Promise<SharedViewPulled>>();
const follow = vi.fn<() => Promise<unknown>>();
const persistent = vi.fn();
let credentialsChanged: Parameters<DohcDesktopBridge["onCloudSessionChanged"]>[0];
beforeEach(() => {
  vi.useFakeTimers();
  visible = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    visible ? "visible" : "hidden",
  );
  check.mockReset().mockResolvedValue({ status: "current", access: "edit" });
  verified.mockReset();
  pull.mockReset().mockResolvedValue("other");
  follow.mockReset().mockResolvedValue("current");
  persistent.mockReset();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  window.dohcDesktop = {
    checkSharedViewAccess: check,
    onCloudSessionChanged: (listener: typeof credentialsChanged) => {
      credentialsChanged = listener;
      return () => undefined;
    },
  } as unknown as DohcDesktopBridge;
});
afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.dohcDesktop;
});
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
function setup() {
  return renderHook(
    ({ workspaceId, admission }) =>
      useSharedViewAccess({
        workspaceId,
        admission,
        enabled: true,
        onVerified: verified,
        pull,
        followStatedLevel: follow,
        onPersistentFailure: persistent,
      }),
    { initialProps: { workspaceId: "A", admission: { superseded: false } } },
  );
}

it("discards an answer after workspace admission is superseded", async () => {
  const response = deferred<CheckSharedViewAccessResult>();
  check.mockReturnValueOnce(response.promise);
  const hook = setup();
  hook.rerender({ workspaceId: "B", admission: { superseded: false } });
  await flush();
  verified.mockClear();
  await act(async () => {
    response.resolve({ status: "ended" });
  });
  expect(verified).not.toHaveBeenCalled();
});

it("pauses a 401 until credentials change, including focus, online and explicit requests", async () => {
  pull.mockRejectedValue(Object.assign(new Error("sign in"), { errorKind: "unauthorized" }));
  const hook = setup();
  await flush();
  await act(() => vi.advanceTimersByTimeAsync(3_600_000));
  for (const event of ["focus", "online"]) act(() => window.dispatchEvent(new Event(event)));
  await act(async () => {
    await hook.result.current();
    await hook.result.current.pull();
  });
  expect(pull).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
  pull.mockResolvedValue("other");
  act(() => credentialsChanged({ phase: "changing", settled: false, sessionKey: "account" }));
  await flush();
  expect(pull).toHaveBeenCalledTimes(1);
  act(() => credentialsChanged({ phase: "ready", settled: true, sessionKey: "account" }));
  await flush();
  expect(pull).toHaveBeenCalledTimes(2);
});

it("drops a stale pull failure after a workspace switch", async () => {
  const pending = deferred<SharedViewPulled>();
  pull.mockReturnValueOnce(pending.promise);
  const hook = setup();
  await flush();
  hook.rerender({ workspaceId: "B", admission: { superseded: false } });
  await flush();
  await act(async () =>
    pending.reject(Object.assign(new Error("old"), { errorKind: "unauthorized" })),
  );
  expect(persistent).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(pull).toHaveBeenCalledTimes(3);
});

it("returns unverified to a write caller when credentials change during access verification", async () => {
  const hook = setup();
  await flush();
  verified.mockClear();
  const response = deferred<CheckSharedViewAccessResult>();
  check.mockReturnValueOnce(response.promise);
  let requested!: Promise<CheckSharedViewAccessResult>;
  act(() => {
    requested = hook.result.current();
  });
  act(() => credentialsChanged({ phase: "changing", settled: false, sessionKey: "Y" }));
  await act(async () => {
    response.resolve({ status: "ended" });
    expect(await requested).toEqual({ status: "unverified" });
  });
  expect(verified).not.toHaveBeenCalled();
});

const more: CheckSharedViewAccessResult = {
  status: "current",
  access: "view",
  relayStatesMore: true,
};

it("starts no follow for a workspace the window has left", async () => {
  const answer = deferred<CheckSharedViewAccessResult>();
  check.mockReturnValueOnce(answer.promise);
  const hook = setup();
  await flush();
  hook.rerender({ workspaceId: "B", admission: { superseded: false } });
  await flush();
  await act(async () => answer.resolve(more));
  expect(follow).not.toHaveBeenCalled();
});
