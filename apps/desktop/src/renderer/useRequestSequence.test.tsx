// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useRequestSequence } from "./useRequestSequence";

describe("request sequences", () => {
  it("retires requests when their workspace identity changes", () => {
    const hook = renderHook(({ workspaceId }) => useRequestSequence([workspaceId]), {
      initialProps: { workspaceId: "a" },
    });
    const requests = hook.result.current;
    const first = requests.next();
    act(() => hook.rerender({ workspaceId: "b" }));
    expect(requests.isCurrent(first)).toBe(false);
    expect(requests.isCurrent(requests.next())).toBe(true);
    hook.unmount();
  });
});
