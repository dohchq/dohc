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
});
