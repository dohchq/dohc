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
const pull = vi.fn<(pressBurst: boolean, hold: boolean) => Promise<SharedViewPulled>>();
const endWait = vi.fn();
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
  endWait.mockReset();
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
        endWait,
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

it("asks again every 30 seconds while a large file is arriving, and reports no failure", async () => {
  pull.mockRejectedValue(Object.assign(new Error("arriving"), { errorKind: "file-arriving" }));
  setup();
  await flush();
  await act(() => vi.advanceTimersByTimeAsync(300_000));
  expect(pull.mock.calls.length).toBeGreaterThanOrEqual(10);
  expect(persistent).not.toHaveBeenCalled();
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

it("waits at the relay for news, and ends the wait for anything asked meanwhile", async () => {
  const waits: ReturnType<typeof deferred<SharedViewPulled>>[] = [];
  pull.mockImplementation((_pressBurst, hold) => {
    expect(hold).toBe(true);
    const wait = deferred<SharedViewPulled>();
    waits.push(wait);
    return wait.promise;
  });
  endWait.mockImplementation(() => waits.at(-1)!.resolve("held"));
  const hook = setup();
  await flush();
  expect(waits).toHaveLength(1);
  // News: the next wait starts a second after this one did, not in 30 s.
  await act(async () => waits[0]!.resolve("held"));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(waits).toHaveLength(2);
  check.mockClear();
  await act(async () => {
    expect(await hook.result.current()).toEqual({ status: "current", access: "edit" });
  });
  expect(endWait).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledOnce();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(waits).toHaveLength(3);
  // A hidden window starts no other wait.
  visible = false;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => waits[2]!.resolve("held"));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(waits).toHaveLength(3);
});

it.each([
  [
    "its window hides",
    () => {
      visible = false;
      document.dispatchEvent(new Event("visibilitychange"));
    },
  ],
  [
    "the sign-in changes",
    () => credentialsChanged({ phase: "changing", settled: false, sessionKey: "Y" }),
  ],
  ["the view closes", (hook: ReturnType<typeof setup>) => hook.unmount()],
  [
    "another view takes the window",
    (hook: ReturnType<typeof setup>) =>
      hook.rerender({ workspaceId: "A", admission: { superseded: false } }),
  ],
] as const)("ends its wait when %s", async (_why, leave) => {
  pull.mockReturnValue(new Promise(() => undefined));
  const hook = setup();
  await flush();
  expect(endWait).not.toHaveBeenCalled();
  act(() => leave(hook));
  expect(endWait).toHaveBeenCalledOnce();
});
