// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAsyncResponseEffect } from "./useAsyncResponseEffect";
import { deferred } from "../testing/deferred";

afterEach(cleanup);

describe("useAsyncResponseEffect", () => {
  it("drops a successful response after its identity is replaced", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const onSuccess = vi.fn();
    const { rerender } = renderHook(
      ({ identity }) =>
        useAsyncResponseEffect(
          () => (identity === "first" ? first.promise : second.promise),
          { onSuccess, onError: vi.fn() },
          [identity],
        ),
      { initialProps: { identity: "first" } },
    );

    rerender({ identity: "second" });
    await act(async () => {
      first.resolve("stale");
      await first.promise;
    });
    expect(onSuccess).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve("current");
      await second.promise;
    });
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith("current");
  });

  it("drops a response after unmount", async () => {
    const response = deferred<string>();
    const onSuccess = vi.fn();
    const view = renderHook(() =>
      useAsyncResponseEffect(() => response.promise, { onSuccess, onError: vi.fn() }, []),
    );

    view.unmount();
    await act(async () => {
      response.resolve("stale");
      await response.promise;
    });
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("drops the retired StrictMode invocation", async () => {
    const retired = deferred<string>();
    const current = deferred<string>();
    const request = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(retired.promise)
      .mockReturnValueOnce(current.promise);
    const onSuccess = vi.fn();
    renderHook(() => useAsyncResponseEffect(request, { onSuccess, onError: vi.fn() }, []), {
      reactStrictMode: true,
    });
    expect(request).toHaveBeenCalledTimes(2);

    await act(async () => {
      retired.resolve("retired");
      await retired.promise;
    });
    expect(onSuccess).not.toHaveBeenCalled();

    await act(async () => {
      current.resolve("current");
      await current.promise;
    });
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith("current");
  });
});
